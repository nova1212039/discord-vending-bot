import { InteractionType, InteractionResponseType, verifyKey } from 'discord-interactions';

export default {
  async fetch(request, env, ctx) {
    if (request.method !== 'POST') {
      const url = new URL(request.url);
      if (url.pathname === '/register') {
        const appRes = await fetch('https://discord.com/api/v10/oauth2/applications/@me', {
          headers: { Authorization: `Bot ${env.DISCORD_TOKEN}` },
        });
        const appData = await appRes.json();
        if (!appData.id) {
          return new Response('Token Error: ' + JSON.stringify(appData), { status: 500 });
        }

        const commands = [
          {
            name: 'add',
            description: '商品を登録します（同じ商品名なら在庫を追加します）',
            options: [
              { name: 'title', description: '商品名', type: 3, required: true },
              { name: 'price', description: '価格（円）', type: 4, required: true },
              { name: 'stock', description: '在庫内容（DMで自動送信するテキスト）', type: 3, required: true },
            ],
          },
          {
            name: 'panel',
            description: '最新の在庫数で自販機パネルを設置します',
          },
          {
            name: 'list',
            description: '現在登録されている商品と在庫一覧を確認します（自分のみ表示）',
          },
          {
            name: 'delete',
            description: '登録済みの商品を削除します',
            options: [
              { name: 'title', description: '削除したい商品名（完全一致）', type: 3, required: true },
            ],
          },
        ];

        const res = await fetch(
          `https://discord.com/api/v10/applications/${appData.id}/commands`,
          {
            method: 'PUT',
            headers: {
              Authorization: `Bot ${env.DISCORD_TOKEN}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(commands),
          }
        );

        if (res.ok) {
          return new Response('All commands (/add, /panel, /list, /delete) registered successfully!', { status: 200 });
        } else {
          const err = await res.text();
          return new Response(`Failed to register commands: ${err}`, { status: 500 });
        }
      }
      return new Response('OK', { status: 200 });
    }

    const signature = request.headers.get('x-signature-ed25519');
    const timestamp = request.headers.get('x-signature-timestamp');
    const body = await request.text();

    const isValidRequest = verifyKey(body, signature, timestamp, env.DISCORD_PUBLIC_KEY);
    if (!isValidRequest) {
      return new Response('Bad request signature.', { status: 401 });
    }

    const interaction = JSON.parse(body);

    // 1. PING応答
    if (interaction.type === InteractionType.PING) {
      return jsonResponse({ type: InteractionResponseType.PONG });
    }

    // KVから商品リストを読み込むヘルパー（旧データ形式にも自動対応）
    const getProducts = async () => {
      const data = await env.VENDING_KV.get('products');
      if (!data) return {};
      const parsed = JSON.parse(data);
      for (const key of Object.keys(parsed)) {
        if (!Array.isArray(parsed[key].stocks)) {
          parsed[key].stocks = parsed[key].stock ? [parsed[key].stock] : [];
          delete parsed[key].stock;
        }
      }
      return parsed;
    };

    // 2. スラッシュコマンド処理
    if (interaction.type === InteractionType.APPLICATION_COMMAND) {
      const { name, options } = interaction.data;

      // 商品登録・在庫追加 (/add)
      if (name === 'add') {
        const title = options.find((o) => o.name === 'title')?.value.trim();
        const price = options.find((o) => o.name === 'price')?.value;
        const stockItem = options.find((o) => o.name === 'stock')?.value;

        const products = await getProducts();
        const existingEntry = Object.entries(products).find(([_, p]) => p.title === title);

        if (existingEntry) {
          const [existingId, existingProduct] = existingEntry;
          existingProduct.price = price;
          existingProduct.stocks.push(stockItem);
          products[existingId] = existingProduct;
          await env.VENDING_KV.put('products', JSON.stringify(products));

          return jsonResponse({
            type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: {
              content: `✅ **既存商品に在庫を追加しました！**\n商品名: **${title}**\n価格: ${price}円\n現在の残り在庫: **${existingProduct.stocks.length}個**\n追加した内容: ||${stockItem}||`,
              flags: 64,
            },
          });
        } else {
          const productId = Date.now().toString(36);
          products[productId] = { id: productId, title, price, stocks: [stockItem] };
          await env.VENDING_KV.put('products', JSON.stringify(products));

          return jsonResponse({
            type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: {
              content: `✅ **新規商品を登録しました！**\n商品名: **${title}**\n価格: ${price}円\n残り在庫: **1個**\n在庫内容: ||${stockItem}||`,
              flags: 64,
            },
          });
        }
      }

      // 在庫一覧確認 (/list)
      if (name === 'list') {
        const products = await getProducts();
        const productList = Object.values(products).filter((p) => p.stocks.length > 0);

        if (productList.length === 0) {
          return jsonResponse({
            type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: { content: '📭 現在登録されている在庫はありません。', flags: 64 },
          });
        }

        const lines = productList.map(
          (p, i) => `**${i + 1}. ${p.title}** (${p.price}円) — 残り **${p.stocks.length}個**\n└ 内容: ${p.stocks.map((s) => `||${s}||`).join(' / ')}`
        );

        return jsonResponse({
          type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: `📦 **現在の登録商品・在庫一覧**\n\n${lines.join('\n\n')}`,
            flags: 64,
          },
        });
      }

      // 商品削除 (/delete)
      if (name === 'delete') {
        const targetTitle = options.find((o) => o.name === 'title')?.value.trim();
        const products = await getProducts();
        const targetEntry = Object.entries(products).find(([_, p]) => p.title === targetTitle);

        if (!targetEntry) {
          return jsonResponse({
            type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: { content: `⚠️ 「${targetTitle}」という商品は見つかりませんでした。`, flags: 64 },
          });
        }

        delete products[targetEntry[0]];
        await env.VENDING_KV.put('products', JSON.stringify(products));

        return jsonResponse({
          type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: { content: `🗑️ **「${targetTitle}」をリストから完全に削除しました！**`, flags: 64 },
        });
      }

      // パネル設置 (/panel)
      if (name === 'panel') {
        const products = await getProducts();
        const availableProducts = Object.values(products).filter((p) => p.stocks.length > 0);

        if (availableProducts.length === 0) {
          return jsonResponse({
            type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: { content: '⚠️ 現在販売できる在庫がありません。先に `/add` で商品を登録してください。', flags: 64 },
          });
        }

        const selectOptions = availableProducts.slice(0, 25).map((p) => ({
          label: `${p.title} - ${p.price}円（残り${p.stocks.length}個）`,
          value: p.id,
          description: `PayPayリンクを入力して購入手続きへ進む`,
        }));

        const summaryList = availableProducts
          .map((p) => `・**${p.title}** ： **${p.price}円**（残り **${p.stocks.length}個**）`)
          .join('\n');

        return jsonResponse({
          type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            embeds: [
              {
                title: '🛒 自動販売機パネル',
                description: `下のメニューから購入したい商品を選んでください。\n選択後、PayPayの受け取りリンク入力画面が開きます。\n\n**【現在のラインナップ】**\n${summaryList}`,
                color: 0x00b0f4,
              },
            ],
            components: [
              {
                type: 1,
                components: [
                  {
                    type: 3,
                    custom_id: 'select_product',
                    placeholder: '購入する商品を選択してください...',
                    options: selectOptions,
                  },
                ],
              },
            ],
          },
        });
      }
    }

    // 3. コンポーネント操作（商品選択・管理者承認/却下ボタン）
    if (interaction.type === InteractionType.MESSAGE_COMPONENT) {
      const customId = interaction.data.custom_id;

      // 商品が選ばれた時 -> PayPayリンク入力モーダルを表示
      if (customId === 'select_product') {
        const productId = interaction.data.values[0];
        const products = await getProducts();
        const product = products[productId];

        if (!product || product.stocks.length === 0) {
          return jsonResponse({
            type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: { content: '⚠️ この商品はすでに売り切れました。最新の `/panel` をご確認ください。', flags: 64 },
          });
        }

        return jsonResponse({
          type: InteractionResponseType.MODAL,
          data: {
            custom_id: `paypay_modal_${productId}`,
            title: `${product.title} (${product.price}円)`,
            components: [
              {
                type: 1,
                components: [
                  {
                    type: 4,
                    custom_id: 'paypay_link',
                    label: 'PayPay受け取りリンクURLのみ入力（パスコード不可）',
                    style: 1,
                    placeholder: 'https://pay.paypay.ne.jp/xxxxxxxxxxxx',
                    required: true,
                  },
                ],
              },
            ],
          },
        });
      }

      // 管理者が「受け取り確認・商品を自動送信」を押した時
      if (customId.startsWith('approve_')) {
        const orderId = customId.replace('approve_', '');
        const orderRaw = await env.VENDING_KV.get(`order_${orderId}`);
        const order = orderRaw ? JSON.parse(orderRaw) : null;

        if (!order) {
          return jsonResponse({
            type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: { content: '⚠️ この注文はすでに処理済みか期限切れです。', flags: 64 },
          });
        }

        const products = await getProducts();
        const currentProduct = products[order.productId];

        if (!currentProduct || currentProduct.stocks.length === 0) {
          await env.VENDING_KV.delete(`order_${orderId}`);
          return jsonResponse({
            type: InteractionResponseType.UPDATE_MESSAGE,
            data: {
              content: `⚠️ **エラー：** 「${order.productTitle}」はすでに他の注文で売り切れのため送信できませんでした。`,
              components: [],
            },
          });
        }

        // 先頭の在庫を1つ取り出す
        const stockToDeliver = currentProduct.stocks.shift();

        // お客さんのDMチャンネルを開いて商品を送信
        const dmRes = await fetch('https://discord.com/api/v10/users/@me/channels', {
          method: 'POST',
          headers: {
            Authorization: `Bot ${env.DISCORD_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ recipient_id: order.buyerId }),
        });
        const dmChannel = await dmRes.json();

        await fetch(`https://discord.com/api/v10/channels/${dmChannel.id}/messages`, {
          method: 'POST',
          headers: {
            Authorization: `Bot ${env.DISCORD_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            content: `🎉 **ご購入ありがとうございます！**\n以下の商品をお届けします。\n\n**商品名:** ${order.productTitle}\n**商品データ:**\n\`\`\`\n${stockToDeliver}\n\`\`\``,
          }),
        });

        // 在庫が0になったら商品自体を削除、まだ残っていれば残数を更新
        const remainingCount = currentProduct.stocks.length;
        if (remainingCount === 0) {
          delete products[order.productId];
        } else {
          products[order.productId] = currentProduct;
        }
        await env.VENDING_KV.put('products', JSON.stringify(products));

        // 注文データを削除
        await env.VENDING_KV.delete(`order_${orderId}`);

        return jsonResponse({
          type: InteractionResponseType.UPDATE_MESSAGE,
          data: {
            content: `✅ **承認完了！** <@${order.buyerId}> のDMに「${order.productTitle}」を送信しました。（残り在庫: **${remainingCount}個**）`,
            components: [],
          },
        });
      }

      // 管理者が「❌ 却下する」を押した時
      if (customId.startsWith('reject_')) {
        const orderId = customId.replace('reject_', '');
        const orderRaw = await env.VENDING_KV.get(`order_${orderId}`);
        const order = orderRaw ? JSON.parse(orderRaw) : null;

        if (order) {
          await env.VENDING_KV.delete(`order_${orderId}`);
          if (order.linkCode) {
            await env.VENDING_KV.delete(`used_link_${order.linkCode}`);
          }
        }

        return jsonResponse({
          type: InteractionResponseType.UPDATE_MESSAGE,
          data: {
            content: `❌ **注文を却下しました**（商品在庫は減っていません）`,
            components: [],
          },
        });
      }
    }

    // 4. PayPayリンク送信後の処理（モーダル送信）
    if (interaction.type === InteractionType.MODAL_SUBMIT) {
      const customId = interaction.data.custom_id;
      if (customId.startsWith('paypay_modal_')) {
        const productId = customId.replace('paypay_modal_', '');
        const products = await getProducts();
        const product = products[productId];

        if (!product || product.stocks.length === 0) {
          return jsonResponse({
            type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: { content: '⚠️ この商品はすでに売り切れました。', flags: 64 },
          });
        }

        const rawInput = interaction.data.components[0].components[0].value.trim();

        // 厳密チェック：https://pay.paypay.ne.jp/ の後に8〜30文字の英数字のみ許可
        const paypayRegex = /^https:\/\/pay\.paypay\.ne\.jp\/([a-zA-Z0-9]{8,30})\/?$/;
        const match = rawInput.match(paypayRegex);

        if (!match) {
          return jsonResponse({
            type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: {
              content: '❌ **無効なリンクです！**\n`https://pay.paypay.ne.jp/...` から始まる正しいPayPayの受け取りリンクURLのみを入力してください。（パスコード付きや余計な文字が入っていると受け付けられません）',
              flags: 64,
            },
          });
        }

        const linkCode = match[1];
        const cleanPaypayLink = `https://pay.paypay.ne.jp/${linkCode}`;

        // 重複チェック：一度提出されたリンクの使い回しをブロック
        const isAlreadyUsed = await env.VENDING_KV.get(`used_link_${linkCode}`);
        if (isAlreadyUsed) {
          return jsonResponse({
            type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: {
              content: '❌ **このPayPayリンクはすでに使用済みです！**\n新しい受け取りリンクを作成してやり直してください。',
              flags: 64,
            },
          });
        }

        const buyerId = interaction.member ? interaction.member.user.id : interaction.user.id;
        const orderId = Date.now().toString(36);

        // 使用済みリンクとしてKVに記録（30日間保持）
        await env.VENDING_KV.put(`used_link_${linkCode}`, orderId, { expirationTtl: 86400 * 30 });

        await env.VENDING_KV.put(
          `order_${orderId}`,
          JSON.stringify({
            orderId,
            buyerId,
            productId: product.id,
            productTitle: product.title,
            productPrice: product.price,
            paypayLink: cleanPaypayLink,
            linkCode,
          }),
          { expirationTtl: 86400 * 7 }
        );
// 管理者（あなた）のDMチャンネルを開いて通知を送信
        const adminUserId = '1498652365295849482';

        const adminDmRes = await fetch('https://discord.com/api/v10/users/@me/channels', {
          method: 'POST',
          headers: {
            Authorization: `Bot ${env.DISCORD_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ recipient_id: adminUserId }),
        });
        const adminDmChannel = await adminDmRes.json();

        if (adminDmChannel.id) {
          await fetch(`https://discord.com/api/v10/channels/${adminDmChannel.id}/messages`, {
            method: 'POST',
            headers: {
              Authorization: `Bot ${env.DISCORD_TOKEN}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              content: `💰 **新規購入リクエストが届きました！**\n・購入者: <@${buyerId}>\n・商品: **${product.title}** (${product.price}円)\n・PayPayリンク: ${cleanPaypayLink}\n\nリンクから **${product.price}円** の受け取り完了後、承認ボタンを押してください。`,
              components: [
                {
                  type: 1,
                  components: [
                    {
                      type: 2,
                      style: 3,
                      label: '受け取り確認・商品を自動送信',
                      custom_id: `approve_${orderId}`,
                    },
                    {
                      type: 2,
                      style: 4,
                      label: '❌ 却下する',
                      custom_id: `reject_${orderId}`,
                    },
                  ],
                },
              ],
            }),
          });
        }
        return jsonResponse({
          type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: '📩 **PayPayリンクを受け付けました！**\n管理者が金額と受け取りを確認次第、あなたのDMに商品が自動送信されます。しばらくお待ちください。',
            flags: 64,
          },
        });
      }
    }

    return new Response('Unhandled interaction', { status: 400 });
  },
};

function jsonResponse(data) {
  return new Response(JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json' },
  });
}

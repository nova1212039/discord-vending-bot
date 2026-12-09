import { InteractionType, InteractionResponseType, verifyKey } from 'discord-interactions';

export default {
  async fetch(request, env, ctx) {
    if (request.method !== 'POST') {
      const url = new URL(request.url);
      if (url.pathname === '/register') {
        const commands = [
          {
            name: 'add',
            description: '商品を登録します',
            options: [
              { name: 'title', description: '商品名', type: 3, required: true },
              { name: 'price', description: '価格（円）', type: 4, required: true },
              { name: 'stock', description: '在庫内容（DMで自動送信するテキスト）', type: 3, required: true },
            ],
          },
          {
            name: 'panel',
            description: '自販機パネルを設置します',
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
          `https://discord.com/api/v10/applications/${env.DISCORD_APPLICATION_ID}/commands`,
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
          return new Response('Commands registered successfully!', { status: 200 });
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

    // KVから商品リストを読み込むヘルパー
    const getProducts = async () => {
      const data = await env.VENDING_KV.get('products');
      return data ? JSON.parse(data) : {};
    };

    // 2. スラッシュコマンド処理
    if (interaction.type === InteractionType.APPLICATION_COMMAND) {
      const { name, options } = interaction.data;

      // 商品登録 (/add)
      if (name === 'add') {
        const title = options.find((o) => o.name === 'title')?.value;
        const price = options.find((o) => o.name === 'price')?.value;
        const stock = options.find((o) => o.name === 'stock')?.value;

        const products = await getProducts();
        const productId = Date.now().toString(36);
        products[productId] = { id: productId, title, price, stock };
        await env.VENDING_KV.put('products', JSON.stringify(products));

        return jsonResponse({
          type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: `✅ **商品を登録しました！**\n商品名: ${title}\n価格: ${price}円\n在庫内容: ||${stock}||`,
            flags: 64,
          },
        });
      }

      // 商品削除 (/delete)
      if (name === 'delete') {
        const targetTitle = options.find((o) => o.name === 'title')?.value;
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
          data: { content: `🗑️ **「${targetTitle}」を削除しました！**`, flags: 64 },
        });
      }

      // パネル設置 (/panel)
      if (name === 'panel') {
        const products = await getProducts();
        const productList = Object.values(products);

        if (productList.length === 0) {
          return jsonResponse({
            type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: { content: '⚠️ 先に `/add` コマンドで商品を登録してください。', flags: 64 },
          });
        }

        const selectOptions = productList.map((p) => ({
          label: `${p.title} - ${p.price}円`,
          value: p.id,
          description: `購入手続きへ進む`,
        }));

        return jsonResponse({
          type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            embeds: [
              {
                title: '🛒 自動販売機パネル',
                description: '下のメニューから購入したい商品を選んでください。\n選択後、PayPayの送金リンク入力画面が開きます。',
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
                    placeholder: '商品を選択してください...',
                    options: selectOptions,
                  },
                ],
              },
            ],
          },
        });
      }
    }

    // 3. コンポーネント操作（商品選択・管理者承認ボタン）
    if (interaction.type === InteractionType.MESSAGE_COMPONENT) {
      const customId = interaction.data.custom_id;

      // 商品が選ばれた時 -> PayPayリンク入力モーダルを表示
      if (customId === 'select_product') {
        const productId = interaction.data.values[0];
        const products = await getProducts();
        const product = products[productId];

        if (!product) {
          return jsonResponse({
            type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: { content: '⚠️ この商品はすでに売り切れました。', flags: 64 },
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
                    label: 'PayPayの受け取りリンクを貼り付けてください',
                    style: 1,
                    placeholder: 'https://pay.paypay.ne.jp/...',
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

        // ★追加：現在の在庫（products）にまだその商品が残っているかチェック
        const products = await getProducts();
        if (!products[order.product.id]) {
          await env.VENDING_KV.delete(`order_${orderId}`);
          return jsonResponse({
            type: InteractionResponseType.UPDATE_MESSAGE,
            data: {
              content: `⚠️ **エラー：** 「${order.product.title}」はすでに他の注文で売り切れ（削除済み）のため送信できませんでした。`,
              components: [],
            },
          });
        }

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
            content: `🎉 **ご購入ありがとうございます！**\n以下の商品をお届けします。\n\n**商品名:** ${order.product.title}\n**商品データ:**\n\`\`\`\n${order.product.stock}\n\`\`\``,
          }),
        });

        // ★追加：送信完了後、KVの商品リストから該当商品を削除して保存
        delete products[order.product.id];
        await env.VENDING_KV.put('products', JSON.stringify(products));

        // 注文データを削除
        await env.VENDING_KV.delete(`order_${orderId}`);

        return jsonResponse({
          type: InteractionResponseType.UPDATE_MESSAGE,
          data: {
            content: `✅ **承認完了！** <@${order.buyerId}> のDMに「${order.product.title}」を送信し、在庫から自動削除しました。`,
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

        if (!product) {
          return jsonResponse({
            type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: { content: '⚠️ この商品はすでに売り切れました。', flags: 64 },
          });
        }

        const paypayLink = interaction.data.components[0].components[0].value;
        const buyerId = interaction.member ? interaction.member.user.id : interaction.user.id;
        const orderId = Date.now().toString(36);

        await env.VENDING_KV.put(
          `order_${orderId}`,
          JSON.stringify({ orderId, buyerId, product, paypayLink }),
          { expirationTtl: 86400 * 7 }
        );

        // 管理者通知チャンネルへ承認ボタン付きメッセージを送信
        if (env.ADMIN_CHANNEL_ID) {
          await fetch(`https://discord.com/api/v10/channels/${env.ADMIN_CHANNEL_ID}/messages`, {
            method: 'POST',
            headers: {
              Authorization: `Bot ${env.DISCORD_TOKEN}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              content: `💰 **新規購入リクエストが届きました！**\n・購入者: <@${buyerId}>\n・商品: **${product.title}** (${product.price}円)\n・PayPayリンク: ${paypayLink}\n\nリンクから受け取り完了後、下のボタンを押すと自動でお客さんのDMに商品が送られます。`,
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
                  ],
                },
              ],
            }),
          });
        }

        return jsonResponse({
          type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: '📩 **PayPayリンクを受け付けました！**\n管理者が受け取りを確認次第、あなたのDMに商品が自動送信されます。しばらくお待ちください。',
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

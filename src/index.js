import { verifyKey, InteractionType, InteractionResponseType } from 'discord-interactions';

// メモリ上の簡易データ保存（※本格運用時はCloudflare KVを紐づけると再起動しても消えなくなります）
const products = new Map();
const pendingOrders = new Map();

export default {
  async fetch(request, env) {
    if (request.method !== 'POST') {
      const url = new URL(request.url);
      if (url.pathname === '/register') {
        const appRes = await fetch('https://discord.com/api/v10/oauth2/applications/@me', {
          headers: { Authorization: `Bot ${env.DISCORD_TOKEN}` },
        });
        const appData = await appRes.json();
        if (!appData.id) {
          return new Response('Token Error: ' + JSON.stringify(appData), { status: 400 });
        }
        const commands = [
          {
            name: 'add',
            description: '商品を登録します',
            options: [
              { name: 'name', description: '商品名', type: 3, required: true },
              { name: 'price', description: '価格（円）', type: 4, required: true },
              { name: 'stock', description: '在庫数', type: 4, required: true },
            ],
          },
          {
            name: 'panel',
            description: '自販機パネルを設置します',
          },
        ];
        const regRes = await fetch(`https://discord.com/api/v10/applications/${appData.id}/commands`, {
          method: 'PUT',
          headers: {
            Authorization: `Bot ${env.DISCORD_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(commands),
        });
        const regData = await regRes.json();
        return new Response('Registered: ' + JSON.stringify(regData), { status: 200 });
      }
      return new Response('Discord Vending Bot is running!', { status: 200 });
    }

    const signature = request.headers.get('x-signature-ed25519');
    const timestamp = request.headers.get('x-signature-timestamp');
    const rawBody = await request.text();

    const isValidRequest = verifyKey(rawBody, signature, timestamp, env.DISCORD_PUBLIC_KEY);
    if (!isValidRequest) {
      return new Response('Bad request signature', { status: 401 });
    }

    const interaction = JSON.parse(rawBody);

    // 1. Discordからの疎通確認 (PING)
    if (interaction.type === InteractionType.PING) {
      return jsonResponse({ type: InteractionResponseType.PONG });
    }

    // 2. スラッシュコマンドの処理 (/add, /panel)
    if (interaction.type === InteractionType.APPLICATION_COMMAND) {
      const { name, options } = interaction.data;

      // 商品登録コマンド: /add
      if (name === 'add') {
        const title = options.find(o => o.name === 'name').value;
        const price = options.find(o => o.name === 'price').value;
        const stock = options.find(o => o.name === 'stock').value;
        const id = Date.now().toString(36);

        products.set(id, { id, title, price, stock });

        return jsonResponse({
          type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: `✅ 商品を登録しました！\n**商品名:** ${title}\n**価格:** ${price}円\n**在庫内容:** ||${stock}||`,
            flags: 64 // 本人にのみ表示
          }
        });
      }

      // 自販機パネル設置コマンド: /panel
      if (name === 'panel') {
        if (products.size === 0) {
          return jsonResponse({
            type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: { content: '⚠️ 先に `/add` コマンドで商品を登録してください。', flags: 64 }
          });
        }

        const itemList = Array.from(products.values())
          .map(p => `・**${p.title}** — **${p.price}円**`)
          .join('\n');

        const buttons = Array.from(products.values()).slice(0, 5).map(p => ({
          type: 2,
          style: 1,
          label: `${p.title} (${p.price}円)`,
          custom_id: `buy_${p.id}`
        }));

        return jsonResponse({
          type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            embeds: [{
              title: '🛒 自動販売機パネル',
              description: `購入したい商品のボタンを押してください。\n\n${itemList}`,
              color: 0x00b0f4
            }],
            components: [{ type: 1, components: buttons }]
          }
        });
      }
    }

    // 3. ボタン押下時の処理 (購入ボタン / 管理者承認ボタン)
    if (interaction.type === InteractionType.MESSAGE_COMPONENT) {
      const customId = interaction.data.custom_id;

      // お客さんが「購入ボタン」を押した時 -> PayPayリンク入力モーダルを表示
      if (customId.startsWith('buy_')) {
        const productId = customId.replace('buy_', '');
        const product = products.get(productId);

        if (!product) {
          return jsonResponse({
            type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: { content: '❌ この商品は現在在庫切れか存在しません。', flags: 64 }
          });
        }

        return jsonResponse({
          type: InteractionResponseType.MODAL,
          data: {
            custom_id: `paypay_modal_${productId}`,
            title: `${product.title} (${product.price}円) の購入`,
            components: [{
              type: 1,
              components: [{
                type: 4,
                custom_id: 'paypay_link',
                label: 'PayPay受け取りリンクを貼り付けてください（パスなし）',
                style: 1,
                placeholder: 'https://pay.paypay.ne.jp/...',
                required: true
              }]
            }]
          }
        });
      }

      // 管理者が「承認して商品を渡す」ボタンを押した時 -> お客さんのDMへ商品送信
      if (customId.startsWith('approve_')) {
        const orderId = customId.replace('approve_', '');
        const order = pendingOrders.get(orderId);

        if (!order) {
          return jsonResponse({
            type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
            data: { content: '⚠️ この注文はすでに処理済みか期限切れです。', flags: 64 }
          });
        }

        // お客さんのDMチャンネルを開いて商品を送信
        const dmRes = await fetch('https://discord.com/api/v10/users/@me/channels', {
          method: 'POST',
          headers: {
            'Authorization': `Bot ${env.DISCORD_TOKEN}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ recipient_id: order.buyerId })
        });
        const dmChannel = await dmRes.json();

        await fetch(`https://discord.com/api/v10/channels/${dmChannel.id}/messages`, {
          method: 'POST',
          headers: {
            'Authorization': `Bot ${env.DISCORD_TOKEN}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            content: `🎉 **ご購入ありがとうございます！**\n以下の商品をお届けします。\n\n**商品名:** ${order.product.title}\n**商品データ:**\n\`\`\`\n${order.product.stock}\n\`\`\``
          })
        });

        pendingOrders.delete(orderId);

        return jsonResponse({
          type: InteractionResponseType.UPDATE_MESSAGE,
          data: {
            content: `✅ **承認完了！** <@${order.buyerId}> のDMに「${order.product.title}」を送信しました。`,
            components: []
          }
        });
      }
    }

    // 4. PayPayリンク送信後の処理 (モーダル送信)
    if (interaction.type === InteractionType.MODAL_SUBMIT) {
      const customId = interaction.data.custom_id;
      if (customId.startsWith('paypay_modal_')) {
        const productId = customId.replace('paypay_modal_', '');
        const product = products.get(productId);
        const paypayLink = interaction.data.components[0].components[0].value;
        const buyerId = interaction.member ? interaction.member.user.id : interaction.user.id;
        const orderId = Date.now().toString(36);

        pendingOrders.set(orderId, { orderId, buyerId, product, paypayLink });

        // 管理者通知チャンネルへ承認ボタン付きメッセージを送信
        if (env.ADMIN_CHANNEL_ID) {
          await fetch(`https://discord.com/api/v10/channels/${env.ADMIN_CHANNEL_ID}/messages`, {
            method: 'POST',
            headers: {
              'Authorization': `Bot ${env.DISCORD_TOKEN}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              content: `💰 **新規購入リクエストが届きました！**\n・購入者: <@${buyerId}>\n・商品: **${product.title}** (${product.price}円)\n・PayPayリンク: ${paypayLink}\n\nリンクから受け取り完了後、下のボタンを押すと自動でお客さんのDMに商品が送られます。`,
              components: [{
                type: 1,
                components: [{
                  type: 2,
                  style: 3,
                  label: '受け取り確認・商品を自動送信',
                  custom_id: `approve_${orderId}`
                }]
              }]
            })
          });
        }

        return jsonResponse({
          type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: '📩 **PayPayリンクを受け付けました！**\n管理者が受け取りを確認次第、あなたのDMに商品が自動送信されます。しばらくお待ちください。',
            flags: 64
          }
        });
      }
    }

    return new Response('Unhandled interaction', { status: 400 });
  }
};

function jsonResponse(data) {
  return new Response(JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json' }
  });
}

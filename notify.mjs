/**
 * 涨见 · 推送通知（可选）
 *
 * 在 GitHub Actions 里配置任意一个 Secrets 即自动发送；全部未配置时静默跳过。
 *
 *   WECOM_WEBHOOK      企业微信群机器人 webhook（手机企业微信 / 微信插件都能收到）
 *   PUSHPLUS_TOKEN     PushPlus 推送加 token（个人微信，关注公众号即可）
 *   SERVERCHAN_KEY     Server酱 SendKey（个人微信）
 *   BARK_URL           Bark 推送地址（iOS 锁屏推送），形如 https://api.day.app/xxxxxxxx
 *   FEISHU_WEBHOOK     飞书群机器人 webhook
 *   DINGTALK_WEBHOOK   钉钉群机器人 webhook
 */

const TIMEOUT_MS = 15000;

async function request(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text().catch(() => '');
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    return { ok: res.ok, status: res.status, text: text.slice(0, 300), json };
  } finally {
    clearTimeout(timer);
  }
}

function postJson(url, body) {
  return request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body)
  });
}

function postForm(url, data) {
  return request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
    body: new URLSearchParams(data).toString()
  });
}

export function notifyEnabled() {
  return !!(
    process.env.WECOM_WEBHOOK ||
    process.env.PUSHPLUS_TOKEN ||
    process.env.SERVERCHAN_KEY ||
    process.env.BARK_URL ||
    process.env.FEISHU_WEBHOOK ||
    process.env.DINGTALK_WEBHOOK
  );
}

/** 发送一条推送；永不抛出异常（推送失败不影响数据写入）。 */
export async function sendNotify({ title, markdown }) {
  const md = String(markdown || '');
  const results = [];

  async function run(name, fn) {
    try {
      const r = await fn();
      const detail = r.json && (r.json.errcode || r.json.code) && !r.ok ? JSON.stringify(r.json).slice(0, 160) : (r.text || '');
      results.push({ name, ok: r.ok, status: r.status });
      console.log(`[notify] ${name} ${r.ok ? '发送成功' : `失败 HTTP ${r.status} ${detail}`}`);
    } catch (error) {
      results.push({ name, ok: false, error: String(error && error.message || error) });
      console.warn(`[notify] ${name} 异常：${error && error.message || error}`);
    }
  }

  const wecom = (process.env.WECOM_WEBHOOK || '').trim();
  if (wecom) {
    await run('wecom', () => postJson(wecom, {
      msgtype: 'markdown',
      markdown: { content: `### ${title}\n${md.replace(/\n/g, '\n')}` }
    }));
  }

  const feishu = (process.env.FEISHU_WEBHOOK || '').trim();
  if (feishu) {
    await run('feishu', () => postJson(feishu, {
      msg_type: 'text',
      content: { text: `${title}\n${md}` }
    }));
  }

  const ding = (process.env.DINGTALK_WEBHOOK || '').trim();
  if (ding) {
    await run('dingtalk', () => postJson(ding, {
      msgtype: 'markdown',
      markdown: { title, text: `### ${title}\n\n${md}` }
    }));
  }

  const pushplus = (process.env.PUSHPLUS_TOKEN || '').trim();
  if (pushplus) {
    await run('pushplus', () => postJson('https://www.pushplus.plus/send', {
      token: pushplus,
      title,
      content: md,
      template: 'markdown'
    }));
  }

  const serverchan = (process.env.SERVERCHAN_KEY || '').trim();
  if (serverchan) {
    await run('serverchan', () => postForm(`https://sctapi.ftqq.com/${encodeURIComponent(serverchan)}.send`, {
      title,
      desp: md
    }));
  }

  const bark = (process.env.BARK_URL || '').trim();
  if (bark) {
    await run('bark', () => postJson(bark.replace(/\/+$/, ''), {
      title,
      body: md,
      group: '涨见'
    }));
  }

  return results;
}

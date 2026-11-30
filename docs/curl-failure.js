export function describeCurlFailure(message) {
  const text = String(message || '');
  if (text.includes('[PROXY_PREFLIGHT_TIMEOUT]')) return { label: '连通性预检超时', hint: '认证入口未在预检总时限内完成检查，本次尚未开始账号登录。', transient: false };
  const code = /\bcurl:\s*\((\d+)\)/i.exec(text)?.[1];
  if (code === '35') {
    const interrupted = /connection (?:closed abruptly|reset by peer)|unexpected eof/i.test(text);
    return interrupted
      ? { label: 'TLS 握手中断', hint: '连接在 TLS 握手时被关闭，未收到这次请求的 HTTP 响应。仅凭此错误无法判断是哪一端断开。', transient: true }
      : { label: 'TLS 握手失败', hint: 'TLS 握手未完成，请查看下方 curl 原因。', transient: false };
  }
  if (code === '28') return { label: '网络请求超时', hint: '请求未在时限内完成；这不是账号验证结果。', transient: true };
  return null;
}

/* ============================================================
   config.js — 站点运行配置（可选）
   ------------------------------------------------------------
   apiBase 留空：与页面同源，访问 http://localhost:3000 时自动调用 /api/ai/debug
   部署到 GitHub Pages 但后端在别处时：填后端地址，例如 "https://your-api.example.com"
   只想用本地 Ollama 直连、不请求后端：把 backend 设为 false
   ============================================================ */
window.__PORTFOLIO_CONFIG__ = {
  apiBase: "",
  backend: true
};

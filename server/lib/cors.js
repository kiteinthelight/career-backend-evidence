"use strict";

function isOriginAllowed(origin, allowedOrigins, selfOrigin) {
  if (!origin) return true;
  const list = Array.isArray(allowedOrigins) ? allowedOrigins : [];
  if (list.includes("*")) return true;
  if (selfOrigin && origin === selfOrigin) return true;
  return list.includes(origin);
}

function corsHeaders(origin, allowedOrigins) {
  const headers = {
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Request-Id",
    "Access-Control-Expose-Headers": "X-Request-Id",
    "Access-Control-Max-Age": "600",
    Vary: "Origin"
  };
  if (allowedOrigins.includes("*")) {
    headers["Access-Control-Allow-Origin"] = "*";
  } else {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

module.exports = { isOriginAllowed, corsHeaders };

/**
 * Process environment for the browser acceptance harness. Imported by the harness
 * right after the E2E guard and BEFORE any application module, so the API's cached
 * env (loadEnv) sees the web origin and the plain-HTTP cookie setting of this lane.
 * ES imports are hoisted, so these assignments cannot live in the harness body.
 */
export const API_PORT = 3411;
export const WEB_PORT = 3421;
export const API_URL = `http://127.0.0.1:${API_PORT}`;
export const WEB_URL = `http://127.0.0.1:${WEB_PORT}`;

process.env.NODE_ENV = "test";
process.env.WEB_ORIGIN = WEB_URL;
// Loopback HTTP only (both servers bind 127.0.0.1); production keeps COOKIE_SECURE=true.
process.env.COOKIE_SECURE = "false";

// Child process for tests/livecheck/repo-images.test.ts and
// tests/livecheck/network-env.test.ts, started with NODE_USE_ENV_PROXY=1 and
// HTTP_PROXY pointing at a listener:
//
//   control <port>  a global fetch() to 127.0.0.1:<port> (goes to the env proxy)
//   guard <port>    repo-images' own calls: preflight() and a request through
//                   the guard proxy (must reach <port> directly)
//   probe <port>    the live check's readiness probe, answers() (must reach
//                   <port> directly)
//   upstream <port> the live mode's recording proxy with <port> as the real
//                   gateway: a request through it (must reach <port> directly)
//
// Prints one JSON line with what happened.

import { Agent, request } from "node:http";

import { startGateway } from "../../tools/livecheck/gateway.js";
import { answers } from "../../tools/livecheck/kept-bb.js";
import { preflight, startGuardProxy } from "../../tools/repo-images/guard-proxy.js";

const [mode, rawPort] = process.argv.slice(2);
const port = Number(rawPort);
const result: Record<string, unknown> = {};

if (mode === "control") {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/control`, { signal: AbortSignal.timeout(5000) });
    result.control = response.status;
  } catch (error) {
    result.control = String(error);
  }
} else if (mode === "probe") {
  result.probe = await answers(`http://127.0.0.1:${port}`);
} else if (mode === "upstream") {
  const key = "sk-env-proxy-test-0001";
  const gateway = await startGateway({ apiKeys: [key], upstream: `http://127.0.0.1:${port}/v1` });
  const agent = new Agent({ keepAlive: false });
  result.upstream = await new Promise((resolve, reject) => {
    const url = new URL(gateway.baseUrl);
    const body = JSON.stringify({ model: "codex/gpt-6-luna", messages: [{ role: "user", content: "title" }] });
    const headers = { authorization: `Bearer ${key}`, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) };
    const req = request({ host: url.hostname, port: url.port, path: `${url.pathname}/chat/completions`, method: "POST", headers, agent }, (answer) => {
      answer.resume();
      resolve(answer.statusCode);
    });
    req.on("error", reject);
    req.end(body);
  });
  agent.destroy();
  await gateway.close();
} else {
  result.preflight = await preflight(`http://127.0.0.1:${port}`);
  const proxy = await startGuardProxy(port);
  const agent = new Agent({ keepAlive: false });
  result.viaGuard = await new Promise((resolve, reject) => {
    const url = new URL(proxy.origin);
    const req = request({ host: url.hostname, port: url.port, path: "/via-guard", agent }, (answer) => {
      answer.resume();
      resolve(answer.statusCode);
    });
    req.on("error", reject);
    req.end();
  });
  agent.destroy();
  await proxy.close();
}
console.log(JSON.stringify(result));

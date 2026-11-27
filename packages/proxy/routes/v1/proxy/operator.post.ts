import { operatorAction, incomingRequestBody, httpActivity } from "@m365-copilot/proxy-lib";
export default defineEventHandler(async event => {
  const headers = getRequestHeaders(event) as HeadersInit;
  const controller = new AbortController();
  const abort = () => controller.abort();
  const { req: incoming, res } = event.node;
  incoming.once("aborted", abort);
  res.once("close", abort);
  try {
    const req = new Request(getRequestURL(event), { method: "POST", headers, body: incomingRequestBody(incoming), duplex: "half", signal: controller.signal } as RequestInit);
    return await operatorAction(req, httpActivity, undefined, undefined, incoming.socket.remoteAddress);
  } finally {
    incoming.off("aborted", abort);
    res.off("close", abort);
  }
});

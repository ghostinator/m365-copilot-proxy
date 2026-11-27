import { modelsResponse } from "@m365-copilot/proxy-lib";

export default defineEventHandler(event => modelsResponse(new Request(getRequestURL(event), { headers: getRequestHeaders(event) as HeadersInit })));

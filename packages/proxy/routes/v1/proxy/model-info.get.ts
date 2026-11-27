import { httpActivity, modelInfoResponse } from "@m365-copilot/proxy-lib";

export default defineEventHandler(event => modelInfoResponse(new Request(getRequestURL(event)), httpActivity));

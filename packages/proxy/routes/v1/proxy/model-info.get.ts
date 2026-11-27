import { accountGateway, httpActivity, modelInfoResponse } from "@m365-copilot/proxy-lib";

export default defineEventHandler(event => modelInfoResponse(new Request(getRequestURL(event)), httpActivity, accountGateway(), event.context.dashboardScope));

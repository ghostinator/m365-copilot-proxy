import { DASHBOARD_SESSION_MS } from "./operator-password.js";

export const dashboardKeyScript = `
const dashboardKeySlot='m365-proxy.dashboard.application-key';
let keyExpiresAt=0;
function storeDashboardKey(value){
  keyExpiresAt=value?Date.now()+${DASHBOARD_SESSION_MS}:0;
  try{
    if(value)localStorage.setItem(dashboardKeySlot,JSON.stringify({value,expiresAt:keyExpiresAt}));
    else localStorage.removeItem(dashboardKeySlot);
  }catch{}
}
function restoreDashboardKey(){
  try{
    const saved=JSON.parse(localStorage.getItem(dashboardKeySlot)||'null');
    if(saved&&typeof saved.value==='string'&&saved.value.length&&saved.value.length<=4096
      &&Number.isSafeInteger(saved.expiresAt)&&saved.expiresAt>Date.now()&&saved.expiresAt<=Date.now()+${DASHBOARD_SESSION_MS}){
      key=saved.value;keyExpiresAt=saved.expiresAt;
    }else if(saved){storeDashboardKey('')}
  }catch{}
}
`;

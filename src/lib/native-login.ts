import { invoke } from "@tauri-apps/api/core";
import { restoreWork } from "./restore-work";

export type Account = [id: string, provider: string, name: string, auth: string, configured: boolean];
export type Services = { revoked?: boolean; accounts: Account[]; routes: [string, string, string, string][] };
export const request = (input: Record<string, string>) => restoreWork.run(async () => {
  const reply = await invoke<{status: number; body: Services & {error?: string}}>("local_api_request", {
    path: "/api/settings/ai-services", method: "POST", body: JSON.stringify(input)
  });
  if (reply.status !== 200 || !reply.body.accounts) throw new Error(reply.body.error || "無法讀取本機連線");
  return reply.body;
});

export const loginTicket = "impeller-pending-login";
type LoginProgress = {phase:"browser"|"exchange"|"expired"|"failed"|"saved";error?:string};

async function resumeLogin(ticket:string, progress:(text:string)=>void,done=()=>false):Promise<Services> {
  const deadline = Date.now()+300000;
  while (Date.now()<deadline) {
    await new Promise(resolve=>setTimeout(resolve,850));
    if (done()) throw new Error("登入已完成");
    if (document.hidden) continue;
    const reply = await invoke<{body:LoginProgress}>("local_api_request",{
      path:"/api/settings/ai-services",method:"POST",body:JSON.stringify({op:"loginStatus",ticket})
    }).catch(()=>null);
    // A transient WebView IPC failure must not discard the pending ticket.
    if (!reply) continue;
    const {body}=reply;
    if (body.phase==="failed") throw new Error(body.error);
    if (body.phase==="expired") throw new Error("登入工作已中斷。請先查看我的帳號，若尚未新增請重新登入。");
    if (body.phase==="saved") return request({});
    if (body.phase==="exchange") progress("已收到瀏覽器回應，正在驗證授權及儲存憑證…");
  }
  throw new Error("無法確認登入進度，請檢查我的帳號。");
}

export async function loginRequest(op:string, values:Record<string,string>,ticket:string,progress:(text:string)=>void){
  if(op==="resume") return resumeLogin(ticket,progress);
  // The long-lived browser request must not hold up restore tracking if its reply is lost.
  return restoreWork.run(async()=>{
    let done=false;
    const original=invoke<{status:number;body:Services & {error?:string}}>("local_api_request",{
      path:"/api/settings/ai-services",method:"POST",body:JSON.stringify({op,...values,ticket})
    }).then(reply=>{
      if(reply.status!==200 || !reply.body.accounts) throw new Error(reply.body.error || "無法讀取登入結果。");
      return reply.body;
    });
    try {return await Promise.race([original,resumeLogin(ticket,progress,()=>done)]);}
    finally {done=true;}
  });
}

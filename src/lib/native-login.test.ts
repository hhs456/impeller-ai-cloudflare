import { afterEach, expect, it, vi } from "vitest";
const { invoke } = vi.hoisted(()=>({invoke:vi.fn()}));
vi.mock("@tauri-apps/api/core",()=>({invoke}));
import { loginRequest } from "./native-login";

afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();invoke.mockReset();});

it.each(["chatgpt","openrouter"])("returns to %s login after losing the browser IPC reply", async provider=>{
  vi.useFakeTimers();
  const page={hidden:true};
  vi.stubGlobal("document",page);
  const progress=vi.fn();
  const result={accounts:[["ai.test",provider,"test","login",true]],routes:[]};
  invoke.mockImplementationOnce(()=>new Promise(()=>{}))
    .mockResolvedValueOnce({body:{phase:"exchange"}})
    .mockResolvedValueOnce({body:{phase:"saved"}})
    .mockResolvedValueOnce({status:200,body:result});
  const pending=loginRequest("login",{provider},"ticket",progress);
  await vi.advanceTimersByTimeAsync(1000);
  expect(invoke).toHaveBeenCalledTimes(1);
  page.hidden=false;
  await vi.advanceTimersByTimeAsync(1800);
  expect(await pending).toEqual(result);
  expect(progress).toHaveBeenCalledOnce();
  expect(invoke.mock.calls.map(([,args])=>JSON.parse(args.body).op)).toEqual(["login","loginStatus","loginStatus",undefined]);
});

it("reports exchange failure without replaying the login code",async()=>{
  vi.useFakeTimers();
  vi.stubGlobal("document",{hidden:false});
  invoke.mockResolvedValueOnce({body:{phase:"failed",error:"交換失敗"}});
  const pending=expect(loginRequest("resume",{},"ticket",vi.fn())).rejects.toThrow("交換失敗");
  await vi.advanceTimersByTimeAsync(900);
  await pending;
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("recovers after a transient status IPC failure without starting another login",async()=>{
  vi.useFakeTimers();
  vi.stubGlobal("document",{hidden:false});
  const result={accounts:[["ai.test","chatgpt","test","login",true]],routes:[]};
  invoke.mockRejectedValueOnce(new Error("IPC unavailable"))
    .mockResolvedValueOnce({body:{phase:"saved"}})
    .mockResolvedValueOnce({status:200,body:result});
  const pending=loginRequest("resume",{},"ticket",vi.fn());
  await vi.advanceTimersByTimeAsync(1800);
  expect(await pending).toEqual(result);
  expect(invoke.mock.calls.map(([,args])=>JSON.parse(args.body).op))
    .toEqual(["loginStatus","loginStatus",undefined]);
});

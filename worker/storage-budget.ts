// One coordinator per R2 account. Only the authenticated sync Worker can reach this binding.
export interface BudgetEnv {
  SYNC: R2Bucket;
  CAPACITY: DurableObjectNamespace;
  R2_ACCOUNT_ID?: string;
  R2_METRICS_TOKEN?: string;
  R2_EXCLUSIVE?: string;
}
type State = { revision?: number; used: number; percent: number; measured?: number; at: number; added: number; pending?: string; consent?: number };
const cap = (percent: number) => percent * 100_000_000;
export function permitted(used: number, measured: number, increase: number, percent: number) {
  return [used, measured, increase, percent].every(n => Number.isSafeInteger(n) && n >= 0)
    && percent >= 1 && percent <= 1000 && Math.max(used, measured) + increase <= cap(percent);
}
export function standardBytes(data: unknown) {
  const s = (data as {result?: {standard?: Record<string,Record<string,number>>}})?.result?.standard;
  let total = 0;
  for (const part of ["published", "uploaded"]) {
    const values = s?.[part];
    if (!values && part === "uploaded") continue;
    for (const key of ["payloadSize", "metadataSize"]) {
      const n = values?.[key];
      if (n === undefined || !Number.isSafeInteger(n) || n < 0) throw Error("invalid metrics");
      total += n;
    }
  }
  return total;
}
export class StorageBudget {
  private tail = Promise.resolve();
  constructor(private ctx: DurableObjectState, private env: BudgetEnv) {}
  fetch(request: Request): Promise<Response> {
    const job = this.tail.then(() => this.handle(request));
    this.tail = job.then(() => undefined, () => undefined);
    return job.catch(() => new Response(null, { status: 503 }));
  }
  private async inventory() {
    let used = 0;
    let cursor: string | undefined;
    do {
      const page: R2Objects = await this.env.SYNC.list({ cursor, limit: 1000 });
      for (const obj of page.objects) used += obj.size;
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return used;
  }
  private async refresh(s: State) {
    const token = this.env.R2_METRICS_TOKEN, account = this.env.R2_ACCOUNT_ID;
    if (s.at && Date.now() - s.at < 60000) return;
    try {
      if (!token || !account || !/^[0-9a-f]{32}$/.test(account)) throw Error("missing configuration");
      const res = await fetch("https://api.cloudflare.com/client/v4/accounts/" + account + "/r2/metrics", {
        headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(10000)
      });
      if (!res.ok) throw Error("metrics unavailable");
      const n = standardBytes(await res.json());
      // Unobserved growth stays reserved until the account metric catches up.
      s.added = Math.max(0, s.added - Math.max(0, n - (s.measured ?? 0)));
      s.measured = n;
    } catch {
      if (token || account || this.env.R2_EXCLUSIVE !== "true") throw Error("no reliable measure");
      s.measured = 0;
      s.added = 0;
    }
    s.at = Date.now();
    await this.ctx.storage.put("state", s);
  }
  private async handle(req: Request) {
    const u = new URL(req.url);
    const store = this.ctx.storage;
    const s: State = await store.get<State>("state") ?? { used: 0, percent: 80, at: 0, added: 0, pending: "initial" };
    if (s.pending) {
      s.used = await this.inventory();
      delete s.pending;
      await store.put("state", s);
    }
    if (u.pathname === "/policy") {
      const percent = Number(u.searchParams.get("percent"));
      if (!Number.isInteger(percent) || percent < 1 || percent > 1000) return new Response(null, {status:400});
      if (req.headers.get("x-policy-version")!==String(s.revision??0)) return new Response(null,{status:409});
      if (percent > 100) {
        if (req.headers.get("x-confirm-policy") !== "v1:" + percent) return new Response(null, {status:403});
        s.consent = Date.now();
      }
      if (percent <= 100) delete s.consent;
      s.revision=(s.revision??0)+1;
      s.percent = percent;
      await store.put("state", s);
      return Response.json({percent});
    }
    const key = u.searchParams.get("key");
    if (u.pathname === "/usage") {
      await this.refresh(s);
      return Response.json({ used: Math.max(s.used, (s.measured ?? 0)+s.added), percent: s.percent, revision:s.revision??0, at:s.at });
    }
    if (!key) return new Response(null,{status:400});
    const old = await this.env.SYNC.head(key);
    if (req.method === "DELETE") {
      if (u.pathname === "/retire-part") {
        // Serialize the reference check with commits. Refuse archives, packed
        // roots and legacy chains when we cannot independently prove safety.
        const match = key.match(/^(v1\/[^/]+\/)bootstrap\/v1\/([a-f0-9]{64})$/);
        const root = req.headers.get("x-root");
        const conflict = () => new Response(null, {status:409});
        if (!match || !root || !/^init_[a-f0-9]{64}$/.test(root) || !old) return conflict();
        const index = await this.env.SYNC.get(match[1]+"chain");
        const first = index && (await index.json<{id:string;hash:string;pack?:string;baseline?:unknown}[]>())[0];
        if (!first || first.id !== root || first.pack || first.baseline || !/^[a-f0-9]{64}$/.test(first.hash)) return conflict();
        const blob = await this.env.SYNC.get(match[1]+first.hash);
        if (!blob || blob.size > 65536) return conflict();
        const raw = await new Response(blob.body).arrayBuffer();
        const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",raw)), b=>b.toString(16).padStart(2,"0")).join("");
        if (digest !== first.hash) return conflict();
        const manifest = JSON.parse(new TextDecoder().decode(raw));
        if (manifest.formatVersion !== 3 || manifest.bundleId !== root || manifest.parentCursor !== null ||
            manifest.datasetId !== decodeURIComponent(match[1].slice(3,-1)) || root !== "init_"+manifest.digest ||
            !Number.isSafeInteger(manifest.size) || manifest.size < 1 || manifest.size > 128*1024*1024 ||
            !Array.isArray(manifest.operations) || manifest.operations.length !== Math.ceil(manifest.size / 2097152) ||
            manifest.operations.some((id:unknown) => typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id) || id === match[2])) return conflict();
      }
      if (u.pathname === "/retire") {
        // Re-read the newly published index inside the same queue as commits.
        const slash = key.lastIndexOf("/");
        const hash = key.slice(slash+1);
        const index = await this.env.SYNC.get(key.slice(0,slash+1)+"chain");
        if (!index || !/^[a-f0-9]{64}$/.test(hash)) return new Response(null,{status:409});
        const chain = await index.json<{hash:string;pack?:string;baseline?:{archive:string}}[]>();
        if (chain[0]?.baseline) {
          const previous=await this.env.SYNC.get(key.slice(0,slash+1)+"baselines/index/"+chain[0].baseline.archive);
          if (!previous || (await previous.json<{hash:string;pack?:string}[]>()).some(e=>e.hash===hash && !e.pack))
            return new Response(null,{status:409});
        }
        if (!chain.some(e=>e.hash===hash && e.pack) || chain.some(e=>e.hash===hash && !e.pack))
          return new Response(null,{status:409});
      }
      if (old) {
        s.pending = key;
        await store.put("state", s);
        await this.env.SYNC.delete(key);
        s.used = Math.max(0, s.used - old.size);
        s.added = Math.max(0, s.added - old.size);
        s.at = 0;
        delete s.pending;
        await store.put("state", s);
      }
      return new Response(null,{status:204});
    }
    const expected = req.headers.get("if-match");
    if (expected ? old?.etag !== expected : !!old) return new Response(null,{status:412});
    const length = Number(req.headers.get("x-length"));
    if (!Number.isSafeInteger(length) || length < 1 || length > 64*1024*1024) return new Response(null,{status:413});
    await this.refresh(s);
    let delta = length - (old?.size ?? 0);
    let index: string | undefined;
    let blob: string | undefined;
    let exists = false;
    if (u.pathname === "/commit") {
      const hash = u.searchParams.get("hash")!;
      blob = key.slice(0,-"chain".length)+hash;
      const chain = old ? await (await this.env.SYNC.get(key))!.json<unknown[]>() : [];
      chain.push({id:u.searchParams.get("id"),hash,size:length});
      index = JSON.stringify(chain);
      const prior = await this.env.SYNC.head(blob);
      if (prior && prior.size !== length) throw Error("bundle size mismatch");
      exists = !!prior;
      delta += new TextEncoder().encode(index).length - (exists ? length : 0);
    }
    if (delta > 0 && !permitted(s.used,(s.measured ?? 0)+s.added,delta,s.percent)) return new Response(null,{status:507});
    if (!req.body || Number(req.headers.get("Content-Length")) !== length) return new Response(null,{status:400});
    s.pending = key;
    s.added += Math.max(0,delta);
    await store.put("state",s);
    if (blob && !exists) {
      const result = await this.env.SYNC.put(blob,req.body,{onlyIf:{etagDoesNotMatch:"*"}});
      if (!result) throw Error("bundle changed");
    }
    const saved = await this.env.SYNC.put(key,index ?? req.body,{onlyIf: expected ? {etagMatches:expected}:{etagDoesNotMatch:"*"}});
    if (!saved) {
      if (!blob) s.added -= Math.max(0,delta);
      await store.put("state",s);
      return new Response(null,{status:412});
    }
    s.used += delta;
    delete s.pending;
    await store.put("state",s);
    return new Response(null,{status:201});
  }
}
export const budget = (env: BudgetEnv) => env.CAPACITY.get(env.CAPACITY.idFromName("account"));
export function write(env: BudgetEnv,key:string,body:ArrayBuffer|string|Uint8Array,etag?:string) {
  const length = typeof body==="string" ? new TextEncoder().encode(body).length : body.byteLength;
  return budget(env).fetch("https://budget/write?key="+encodeURIComponent(key),{
    method:"PUT", body:body instanceof Uint8Array ? body.slice().buffer : body, headers:{"x-length":String(length),...(etag?{"if-match":etag}:{})}
  });
}

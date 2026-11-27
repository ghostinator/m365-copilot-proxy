import { createHash, randomUUID } from "node:crypto";
import { ModelSession, positiveInt, type ModelSessionOptions } from "@m365-copilot/core";
import type { z } from "zod/v4";
import type { ChatCompletionRequest } from "./schemas.js";
type Body = z.infer<typeof ChatCompletionRequest>;
type Message = Body["messages"][number];

export function messageDigest(m: Message): string {
  return createHash("sha256").update(JSON.stringify({ role: m.role, content: m.content ?? null, tool_call_id: m.tool_call_id, name: m.name, tool_calls: m.tool_calls?.map(t => ({ id: t.id, name: t.function.name, arguments: t.function.arguments })) })).digest("hex");
}
export function toolScope(tools: Body["tools"], identity: string): string {
  const schemas = (tools ?? []).map(t => [t.function.name, t.function.parameters]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return JSON.stringify([identity, schemas]);
}

export interface ConversationState {
  session: ModelSession;
  sentMessageCount: number;
  lastAccessedAt: number;
  pendingNote: string | null;
  servedRoute?: string;
  history: string[];
  reply?: string;
  identity: string;
}

/** One upstream account: serialize complete turns, including streamed production. */
export class SessionPool {
  private conversations = new Map<string, ConversationState>();
  private queue: {caller:string;signal:AbortSignal;resolve:(release:()=>void)=>void;reject:(error:unknown)=>void;abort:()=>void}[] = [];
  private rotation:string[]=[];
  private active=false;
  private waiting = 0;
  readonly shutdown = new AbortController();
  close() { this.shutdown.abort(new Error("Proxy is shutting down")); this.conversations.clear(); }
  constructor(private sessionOptions: ModelSessionOptions = {}) {}

  async acquire(signal?: AbortSignal, caller="local"): Promise<() => void> {
    signal=AbortSignal.any([...(signal?[signal]:[]),this.shutdown.signal,AbortSignal.timeout(positiveInt(process.env.M365_QUEUE_TIMEOUT_MS,120000))]);
    signal.throwIfAborted();
    if(this.waiting>=positiveInt(process.env.M365_MAX_PENDING_REQUESTS,32))throw Error("The proxy request queue is full");
    this.waiting++;
    return new Promise((resolve,reject)=>{
      const entry={caller,signal:signal!,resolve,reject,abort:()=>{
        const index=this.queue.indexOf(entry);if(index<0)return;this.queue.splice(index,1);this.waiting--;
        if(!this.queue.some(e=>e.caller===caller))this.rotation=this.rotation.filter(c=>c!==caller);
        reject(signal!.reason);this.dispatch();
      }};
      if(!this.queue.some(e=>e.caller===caller))this.rotation.push(caller);
      this.queue.push(entry);signal!.addEventListener('abort',entry.abort,{once:true});this.dispatch();
    });
  }
  private dispatch(){
    if(this.active||!this.queue.length)return;
    const fair=process.env.M365_FAIR_QUEUE==="1";
    const caller=this.rotation[0],index=fair?this.queue.findIndex(e=>e.caller===caller):0;
    const [entry]=this.queue.splice(index,1);this.rotation=this.rotation.filter(c=>c!==entry.caller);
    if(this.queue.some(e=>e.caller===entry.caller))this.rotation.push(entry.caller);
    entry.signal.removeEventListener('abort',entry.abort);this.active=true;let released=false;
    entry.resolve(()=>{if(released)return;released=true;this.active=false;this.waiting--;this.dispatch()});
  }

  resolve(messages: Message[], tools?: Body["tools"], identity = ""): ConversationState {
    const now = Date.now();
    for (const [id, state] of this.conversations) if (now - state.lastAccessedAt > 30 * 60_000) this.conversations.delete(id);
    const scope = toolScope(tools, identity);
    const digests = messages.map(messageDigest);
    // Only the exact acknowledged prefix and assistant reply may continue a turn.
    const matches = [...this.conversations.values()].filter(s => s.identity === scope && s.history.length > 0 && digests.length > s.history.length && s.history.every((d, i) => d === digests[i]) && (!s.reply || digests[s.history.length] === s.reply));
    // Only acknowledged turns count: a failed turn may have advanced sentMessageCount without recording history.
    if (matches.length === 1) { matches[0].lastAccessedAt = now; matches[0].sentMessageCount = matches[0].history.length; return matches[0]; }
    // Ambiguous histories start fresh. Never guess which server-side state is right.
    const max = positiveInt(process.env.M365_MAX_SESSIONS, 128);
    while (this.conversations.size >= max) {
      const oldest = [...this.conversations].sort((a, b) => a[1].lastAccessedAt - b[1].lastAccessedAt)[0];
      this.conversations.delete(oldest[0]);
    }
    const state: ConversationState = { session: new ModelSession(this.sessionOptions), sentMessageCount: 0, lastAccessedAt: now, pendingNote: null, history: [], identity: scope };
    this.conversations.set(randomUUID(), state);
    return state;
  }

  acknowledge(state: ConversationState, messages: Message[], reply: Message): void {
    state.history = messages.map(messageDigest);
    state.reply = messageDigest(reply);
    state.sentMessageCount = messages.length;
    state.lastAccessedAt = Date.now();
  }
  get size() { return this.conversations.size; }
  get status() { return { sessions: this.conversations.size, pending: this.waiting }; }
}

# Models and routing

Which models the proxy exposes, how each routes, and the quirks of each.

| Model ID | M365 Tone | Description |
|---|---|---|
| `gpt-6-think-deeper` | Gpt_6_Reasoning | GPT-6 reasoning. **Needs a paid/premium Copilot seat** (see below); 30/30 on the bench (agent-less, `relay` framing). Defaults to `relay_batch`: 20/20 at 2.1 turns per task (relay: 3.2), 10/10 driving real pi |
| `gpt-6-sol` | Gpt_6_Sol_Reasoning | GPT-6 Sol ("GPT 6.0 Sol" in the web UI). **Works on every account**, no paid seat needed; uses the tool agent only on a premium account (see below). Defaults to `relay_batch`: 40/40 on the bench with the agent, 60/60 without, 30/30 driving real pi, at 2.1 turns per bench task either way |
| `gpt-6.1-sol` | Gpt_61_Sol_Reasoning | GPT-6.1 Sol ("GPT-6.1 Sol" in the web UI). **Works on every account**, and uses the tool agent only on a premium account, like `gpt-6-sol`. Defaults to `relay_batch`: 40/40 on the bench, 30/30 driving real pi, at 2.7 turns per bench task with the agent and 2.2 without, and without the agent it keeps out of its sandbox, which `gpt-6-sol` doesn't always (see below) |
| `gpt-6.2-sol` | Gpt_62_Sol_Reasoning | Uses the paid scenario without the tool agent by default. One live turn succeeded and returned daily and weekly balances. Starts with `relay_batch` for tools. [Probe evidence](hypotheses.md#november-26-gpt-62-sol-follow-up) |
| `gpt-5.6-think-deeper` | Gpt_5_6_Reasoning | GPT-5.6 reasoning — 27/30 on the bench, tied with `gpt-5.5-think-deeper` |
| `gpt-5.6` / `gpt-5.6-quick` | Gpt_5_6_Chat | GPT-5.6 fast ("GPT 5.6 Quick response" in the web UI). **Weak at tool calling** — 7/30 on the bench (see below) |
| `gpt-5.5-think-deeper` | Gpt_5_5_Reasoning | **Recommended default for agents/tool-calling** — 26/30 on the bench |
| `gpt-5.5` / `gpt-5.5-quick` | Gpt_5_5_Chat | GPT-5.5 fast — 16/30 on the bench, the strongest benchmarked chat tone |
| `m365-copilot` / `auto` | magic | Auto-routing — high-variance at tool-calling (confabulates; see below) |
| `quick` | Gpt_5_5_Chat | Alias of `gpt-5.5` (its old `Gpt_Quick` tone was retired — see below) |
| `think-deeper` | Gpt_5_5_Reasoning | Alias of `gpt-5.5-think-deeper` (its old `Gpt_Reasoning` tone was retired) |
| `claude` / `claude-sonnet` / `claude-sonnet-4.6` | Claude_Sonnet | Real Anthropic Claude Sonnet 4.6 (agent-less path) — 78/90 on the bench with the `relay` framing (47/76 with `baseline`). Defaults to `relay_batch`: 40/40, and 21% fewer turns driving real pi (20/20). `claude-sonnet-4.5` is kept as an alias |
| `claude-sonnet-5.5` | Claude_Sonnet (paid scenario) | Claude Sonnet 5.5. **Needs a paid/premium Copilot seat** — same tone as above, the scenario picks the model — and has a separate quota: 80 turns a day, 150 a week (see below). Defaults to `relay`, inherited from Sonnet 5 (not benchmarked yet) |
| `claude-sonnet-5` | Claude_Sonnet_5 (paid scenario) | Claude Sonnet 5. **Needs a paid/premium Copilot seat**; no separate quota. 27/30 on the bench with the `relay` framing (6/40 with `baseline`; see below) |
| `claude-sonnet-think-deeper` | Claude_Sonnet_Reasoning | Claude reasoning |
| `claude-opus` / `claude-opus-5.5` | Claude_Opus (paid scenario) | Claude Opus 5.5. **Needs a paid/premium Copilot seat** and has a small separate quota: 40 turns a day (see below). 10/10 on the bench with `relay`; defaults to `relay_batch`. `claude-opus-5` is kept as an alias |
| `claude-opus-4.8` | Claude_Opus (included scenario) | Claude Opus 4.8. **Premium accounts only**, but **no** priority-access quota. With its default `relay_batch` framing and the tool agent: 30/30 on the bench at 2.5 turns per task, 10/10 driving real pi. `claude-opus-4.5` is kept as an alias (it was Opus 4.5 until October 2026) |
| `gpt-5.4` / `gpt-5.4-quick` | Gpt_5_4_* | GPT-5.4 |
| `gpt-5.3` / `gpt-5.3-think-deeper` | Gpt_5_3_* | GPT-5.3 |
| `gpt-5.2` / `gpt-5.2-think-deeper` | Gpt_5_2_* | GPT-5.2 |

Bench scores are 10 tasks × 3 reps with the confab-retry **off** (`M365_NO_CONFAB_RETRY=1`), so
every first-try give-up counts, including ones the proxy's retry would normally recover
([hypotheses §19](hypotheses.md)). GPT-6's 24/30 was measured with the retry on, so it
isn't directly comparable.

> **Microsoft retired the `*_Quick` tones; `*_Chat` tones replaced them.** Every `quick` /
> `*-quick` model ID still works and resolves to the replacement `*_Chat` tone (e.g.
> `gpt-5.3-quick` → `Gpt_5_3_Chat`), so existing configs need no change.

> ✅ **For tool calling, use `gpt-5.5-think-deeper` (the default when no model is sent).**
> The current agent + fenced/shell-routing path makes this reasoning tone robust:
> 26/30 on the bench, tied with `gpt-5.6-think-deeper` and well ahead of every benchmarked
> chat tone (docs/hypotheses.md §19), and 100% compliance and solve across prompt/toolset
> sizes in the tool-call harness (§12.10/§12.11). The **default `m365-copilot` (magic) tone is *not* reliable** for
> tools — it confabulates ("I no longer have access to the filesystem tools") and solves
> ~0% of real tasks (§12.11); a proxy request with no `model` field already defaults to
> `gpt-5.5-think-deeper` for this reason.
>
> ⚠️ The **older** reasoning tones (`gpt-5.2`/`gpt-5.3`/`gpt-5.4` `*-think-deeper`, bare
> `gpt-5.4`) route through M365's `DeepLeo` pipeline, which meta-analyzes the
> injected prompt and can disengage from tools. Prefer `gpt-5.5-think-deeper`.
> See [protocol reference](m365-copilot-api.md) §5/§10.

### Add an operator-verified route

Put independently verified tone and scenario pairs in `model-routes.json` in the
proxy's private data directory (`M365_DATA_DIR`, or `~/.config/opencode-m365` by
default). Use a unique model ID. This example adds an alias for a built-in route.

```json
{
  "version": 1,
  "routes": [
    { "id": "local-gpt-62-sol", "tone": "Gpt_62_Sol_Reasoning", "scenario": "paid" }
  ]
}
```

The `paid` scenario uses `OfficeWebPaidCopilot` and `Premium`. The `included`
scenario uses `OfficeWebIncludedCopilot` and `Starter`. The account needs the
corresponding Microsoft access. Imported routes use the agent-less path by
default and respect `M365_FORCE_AGENT`, `M365_SCENARIO` and `M365_LICENSE_TYPE`.

Unlock operator access in **Settings** and open **Models**. Select **Preview
route changes** to validate the host file and list added, changed and removed IDs.
Select **Reload model routes** to apply the preview. If either the file or active
registry changes before you apply, preview it again. If chat requests or model
checks are active or queued, wait until the proxy is idle. If a client profile
uses an ID you want to remove, change the profile
first. Successful changes appear in the dashboard and `/v1/models` without a
service restart. Update client configurations separately if they cache model IDs.

Use `{"version":1,"routes":[]}` to remove all imported routes. If the file is
missing or invalid during reload, the proxy retains the current routes.
An unchanged valid preview requires no action.
The next turn on a changed route starts a fresh upstream conversation using the
full history supplied by the client.

The proxy accepts up to 100 routes and a 64 KiB file. Duplicate IDs, built-in IDs,
retired tones, extra fields, or a malformed catalog reject the whole file. Startup
logs report an invalid file and the proxy continues with the built-in catalog.
Preview and reload use the local file without contacting Microsoft. They do
not discover models or establish account access or tool compatibility.

### GPT-5.6 chat (`gpt-5.6` / `gpt-5.6-quick`) — newer, and worse at agentic work

The web client calls this one **"GPT 5.6 Quick response"**, which is the shape to expect:
it is the chat sibling of `gpt-5.6-think-deeper`, not a reasoning tone, and it self-identifies
as "the GPT-5 chat model" — exactly as `Gpt_5_5_Chat` does. Neither tone will tell you which
generation is actually answering, so don't pick between them on self-report.

**Pick it for chat, not for tools.** A higher version number is not an upgrade here: on the
bench it solves **7/30**, against **16/30** for `gpt-5.5`. Its low message count (39 vs 69)
is not efficiency: 22 of its 23 failures gave up before making a single tool call. See
[hypotheses §19](hypotheses.md).

**No entitlement needed.** It reaches a model on the default `OfficeWebIncludedCopilot`
scenario, so the proxy sends nothing special for it. This is newly true: until recently the
tone deflected with the canned `BotConnection` apology on the included scenario while serving
normally under `OfficeWebPaidCopilot` — it was entitlement-gated like Opus, which
[hypotheses §12.15](hypotheses.md) had misfiled as a permanently dead route.
See [§18](hypotheses.md) for the correction.

### GPT-6 (`gpt-6-think-deeper`) — entitlement, but no separate quota

**It needs the paid scenario, exactly like Opus.** On the default
`OfficeWebIncludedCopilot` the `Gpt_6_Reasoning` tone is accepted and then deflects with the
canned apology; under `OfficeWebPaidCopilot` it serves normally. The proxy sends the paid
scenario automatically whenever the resolved tone is `Gpt_6_Reasoning`, so nothing has to be
configured — but this is an **entitlement, not a bypass**, and a seat without paid/premium
access will see the apology no matter which scenario is requested.

**It is not metered separately, and that is the part worth stating.** The paid scenario is an
entitlement gate; it does not imply a budget. GPT-6 has no priority-access allowance and is
throttled by the same per-conversation cap and thread-rate governor as every other model, so
none of the Opus advice about rationing turns applies.

**Tool calls go without the tool agent, and with a `relay` framing.** With the Copilot Studio
tool agent attached, `Gpt_6_Reasoning` doesn't serve at all (a canned apology, on every account),
so the proxy sends GPT-6 tool requests agent-less, as it does Claude's (#41). Agent-less, under the
`baseline` framing GPT-6 worked in M365's own code interpreter instead of calling your tools:
0/30 on the bench. Under `relay` it scored **30/30** (confab-retry off, 2026-10-01), and 5/5 driving
real pi. The default is now `relay_batch`, which asks it to put as much as it can into each block:
20/20 on the bench at 2.1 turns per task against relay's 3.2, and 10/10 through real pi at 3 turns
per run (hypotheses §25). `M365_FORCE_AGENT=1` and `M365_FRAMING_VARIANT` still override both.
`gpt-5.5-think-deeper` remains the recommended default and the no-model fallback, because it needs
no entitlement: making GPT-6 the default would hand most seats a model they can't reach.

### GPT-6 Sol (`gpt-6-sol`) — no entitlement, the agent only on premium

The web client calls it **"GPT 6.0 Sol"**; the tone is `Gpt_6_Sol_Reasoning` and it identifies
itself as the GPT-6 reasoning model. Unlike `gpt-6-think-deeper` it is **not** entitlement-gated: it
serves on the default included scenario on premium and non-premium accounts alike, so the proxy
sends nothing special for it.

**The tool agent depends on the account.** With the Copilot Studio tool agent attached, GPT-6 Sol
serves on a premium (paid Copilot) account and returns a canned apology on a non-premium one.
Nothing in the login token tells the two apart, so the proxy tries: the first tool request carries
the agent, and if it comes back as that dead route the proxy remembers it for the rest of the
process and re-sends the request without the agent. Your client never sees the failure; a
non-premium account spends one ~3 s turn per proxy start, which `M365_FORCE_AGENT=0` avoids. A
premium account occasionally returns the same apology as a one-off; once the agent has answered,
the proxy treats that as a transient and retries instead of dropping the agent.

**Without the agent it has a sandbox of its own.** It runs `bash` in a remote machine (`/mnt/data`,
`/home/oai`), finds none of your files there, and asks you to upload them, or hands back a Teams link
to a file it made. Turning off M365's code interpreter (`M365_NO_CODE_INTERPRETER=1`) doesn't stop
it. The user-voice `relay` framing does: on the bench it solved 60/60 agent-less, against 0–6/10 for
every other framing, and 30/30 with the agent (the others 3–9/10). Its batching variant,
`relay_batch`, is the default on both paths: it keeps relay's wording and asks for one script per
turn, which cut the turns by a third on the bench (60/60 agent-less, 40/40 with the agent) and by a
fifth to a quarter in real pi (30/30 runs). It doesn't send GPT-6 Sol to its sandbox any more often
than `relay` (an earlier, smaller run suggested it did; the retest found no difference). Details:
[hypotheses §23, §28](hypotheses.md).

### GPT-6.1 Sol (`gpt-6.1-sol`) — GPT-6 Sol's routing, and the `relay_batch` framing

The web client calls it **"GPT-6.1 Sol"**; the tone is `Gpt_61_Sol_Reasoning`, and like GPT-6 Sol it
identifies itself as the GPT-6 reasoning model. It is routed exactly like `gpt-6-sol`: the default
included scenario, which serves it on premium and non-premium accounts alike, and the tool agent
only on a premium account, which the proxy learns from the first tool request (see above).

**It has a separate allowance, which the proxy doesn't use.** The paid scenario serves it too, but
every paid turn spends a GPT-6.1 Sol allowance of 40 turns a day and 75 a week, the size of Opus
5.5's; included turns spend nothing, and a non-premium account can't use the paid scenario at all.
So the proxy stays on the included one. Whether the paid scenario serves a newer model behind the
same name is still open: the model can't tell you, since its self-description is M365's.

**It defaults to `relay_batch` on both paths.** Without the agent it has a sandbox like GPT-6 Sol's,
and the framings that put the instructions in a `<system>` block send it there: `baseline` solved
0/20 and `minimal` 2/20. The framings written as the user's own request kept it out entirely. As with
GPT-6 Sol, it went to the sandbox no more often under `relay_batch` than under `relay` (never, on the
bench), so here the turn saving decides: 40/40 on the bench against relay's 39/40 at 17% fewer turns
with the agent and 36% fewer without, and 30/30 runs driving real pi at 29% and 47% fewer turns (about
4 and 3 per run). Details: [hypotheses §27](hypotheses.md).

**Without the agent it matches GPT-6 Sol on the bench, but stays out of its sandbox.** Side by side
on both non-premium accounts, the two solved the same tasks at the same turns under every framing:
`relay_batch` and `honest` everything (about 2.1 and 2.9 turns per task), `baseline` and `minimal`
nothing. The difference is the sandbox: told by the user's note that it's the wrong machine, GPT-6.1
Sol never went into it under `relay_batch` (0 of 80 bench tasks and pi runs so far), where GPT-6 Sol
still looks around in it on about a quarter of tasks — harmless, but on a non-premium account
`gpt-6.1-sol` is the tidier of the two. It also shows the included scenario's GPT-6.1 Sol isn't GPT-6
Sol under a new name. Details: [hypotheses §29](hypotheses.md).

### Sonnet 5 and 5.5 (`claude-sonnet-5`, `claude-sonnet-5.5`) — their own sandbox, and the `relay` framing

`Claude_Sonnet` is Sonnet 4.6 on the included scenario and **Sonnet 5.5** on the paid one, and
Sonnet 5 has its own tone, `Claude_Sonnet_5`, which is likewise Sonnet 4.6 unless the scenario is
paid. So both need a paid/premium seat, like Opus. Microsoft made that switch on 2026-10-06: before
it, the paid `Claude_Sonnet` was Sonnet 5, which is why `claude-sonnet-5` now maps to the new tone.

**Sonnet 5.5 is metered: 80 turns a day, 150 a week**, separately from Opus, one per turn (in a
coding loop, one per tool call). The proxy handles it like the Opus quota below:
`usage.x_m365_sonnet55_daily_remaining` / `x_m365_sonnet55_weekly_remaining` on every response, a
429 once it's used up, and an opt-in fallback, `M365_SONNET_FALLBACK_MODEL` (e.g. `claude-sonnet-5`,
which isn't metered). Sonnet 5 has no such quota.

Sonnet 5 arrives with **its own tools** (`bash_tool`, `create_file`, …) running in a remote
sandbox (`/home/claude`) that cannot see your files, and it reads the proxy's usual
`<system>`-tagged tool framing as a prompt injection — so with that framing it inspects its own
empty sandbox and reports that your files don't exist (6/40 on the bench). Sonnet 5.5 has the same
sandbox. The proxy therefore gives every Sonnet model a user-voice framing instead. Sonnet 5's
default is `relay`: a plain note
asking it to guide you through your terminal one command at a time, which also tells it the sandbox
is the wrong machine. That scores **27/30** on the bench (from 5/30) and solved **5/5** fix-bug runs
through real pi. Sonnet 4.6 beat `baseline` with it too (78/90 vs 47/76), and now defaults to
`relay_batch`, the same note asking it to put as much as it can into each block: same solves, 21%
fewer turns through real pi (39/39). On Sonnet 5 that saved only 6% in pi, so it stays on `relay`.
Sonnet 5.5 starts on `relay` too, until it has been benchmarked.
Override with `M365_FRAMING_VARIANT` as usual. Details: hypotheses §21, §25, §26.

### Opus (`claude-opus`, `claude-opus-4.8`) — two models, one with a small quota

The `Claude_Opus` tone serves two models, picked by the `scenario` the WebSocket is opened with:

| Model ID | Model | Scenario | Who can use it | Quota |
|---|---|---|---|---|
| `claude-opus` (`claude-opus-5.5`, `claude-opus-5`) | Claude Opus 5.5 | `OfficeWebPaidCopilot` | paid/premium seat | small priority-access quota |
| `claude-opus-4.8` (`claude-opus-4.5`) | Claude Opus 4.8 | `OfficeWebIncludedCopilot` | premium account | none beyond the usual throttling |

The proxy picks the scenario from the model ID, so nothing has to be configured. This is an
**entitlement, not a bypass**: without a paid/premium seat neither model serves. `claude-opus`
then gets a licence-refusal message, and `claude-opus-4.8` a 502 saying it's premium-only. `licenseType`
alone unlocks nothing; override either with `M365_SCENARIO` / `M365_LICENSE_TYPE`.

**`claude-opus-4.8`'s tool requests carry the Copilot Studio tool agent**, like `claude-opus`'s.
Without the agent Opus 4.8 has a code interpreter of its own, and unless the framing steers it away it
works there instead of in your harness, reporting success on files it never touched. The default
`relay_batch` framing does steer it away, and there the two paths solve the same, so the agent is the
safety margin. Requests without tools go without it. Until October 2026 this route served Claude Opus
4.5, and only through the agent; `claude-opus-4.5` now reaches Opus 4.8 (see hypotheses §24, §36).

**`claude-opus` is metered separately: 40 turns a day, 75 a week.** Opus 5.5 draws on a "priority
access" budget distinct from the ~600-message conversation cap, and **every M365 turn costs one,
whatever its size**. In an agent loop every tool call is a turn, so one coding task costs 3–5 and a
day's budget is gone after about ten tasks. That's what [issue #18](https://github.com/cramt/m365-copilot-proxy/issues/18)
ran into; a shorter prompt doesn't help. Both budgets reset at **midnight UTC**, the weekly one on Monday.

What the proxy does about it:
- **Shows the budget:** every `claude-opus` response carries `usage.x_m365_opus_daily_remaining` and
  `usage.x_m365_opus_weekly_remaining`.
- **Says when it's used up:** M365 ends the turn with a refusal (*"You've used your available priority
  access to the Opus model for today…"*), which the proxy turns into **HTTP 429**
  (`code: priority_access_exhausted`, `param: day|week`) with a `Retry-After` to the reset — on the
  streaming path an `error` chunk with the same fields. It then answers further `claude-opus`
  requests itself until the reset, without spending M365 turns on more refusals.
- **Can fall back to Opus 4.8:** with `M365_OPUS_FALLBACK_MODEL=claude-opus-4.8`, a `claude-opus`
  request that hits the wall is sent to `claude-opus-4.8` instead (unmetered, premium accounts only),
  and so is every later one until the reset. The response's `model` field says which model answered.
- **Spends fewer turns:** the `relay_batch` framing (below) asks the model to do as much as it can
  per tool call, and avoids the jailbreak-filter retries that cost `claude-opus`'s old default framing
  a wasted turn on about 40% of tasks.

**Both use the tool agent and the `relay_batch` framing.** On the bench Opus 4.5 solved nearly every
task whatever the framing, so two other things decided it. M365's jailbreak classifier: the proxy's
older `<system>`-tagged framings tripped it on a third of the tasks (each one a wasted turn and a
retry in a fresh conversation), the user-voice `relay` framings on none. And turns:
`relay_batch` asks the model to put as much as it can into each command block, which took Opus 4.5
from 3.65 to 2.30 turns per bench task (20/20 either way) and from 6 to 3.5 turns per real-pi run
(10/10 either way) — on Opus 5.5 that's ~17 tasks a day instead of ~11. The cost to watch is a
block that acts before it has seen any output; in pi every edit still came after a read. Opus 5.5
went 10/10 on the bench with `relay`; it hasn't been benched with `relay_batch` yet. Opus 4.8, which
replaced Opus 4.5, went 30/30 with it at 2.5 turns per task.
Override with `M365_FRAMING_VARIANT` as usual. Details: [hypotheses §24, §36](hypotheses.md).

## Account gateway model routes

Migration keeps the registry and existing model IDs. Each active application's
profile default carries into its routing rule. An explicit model still takes
precedence and must be permitted by the key and the model's account rule.
`/v1/models` lists that intersection independently of transient worker health.
A conversation stays assigned to its original worker, including retries.
Unavailable and exhausted routes return their own errors without switching
accounts after dispatch.

The operator dashboard reports saved account usage and observed quota. Account
gateway mode supports registry preview and requires a restart for registry
updates. Active dashboard model checks are unavailable in this mode.

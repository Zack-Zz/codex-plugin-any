import fs from "node:fs";
import path from "node:path";

export function installDelegationCodex(directory) {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "codex"), `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), readline = require("node:readline");
const ledger = path.join(process.env.TMPDIR, "fixture.json");
let state = fs.existsSync(ledger) ? JSON.parse(fs.readFileSync(ledger)) : { next: 1, threads: {}, starts: 0, steers: 0 };
const save = () => fs.writeFileSync(ledger, JSON.stringify(state));
const send = (v) => process.stdout.write(JSON.stringify(v) + "\\n");
let timer, turn, thread, answer, waitingForClarification;
const done = (status = "completed") => {
  clearTimeout(timer);
  send({method:"item/completed", params:{threadId:thread, turnId:turn, item:{type:"agentMessage", text:answer || "Evidence for " + turn}}});
  send({method:"turn/completed", params:{threadId:thread, turn:{id:turn, status, error:null}}});
};
readline.createInterface({input:process.stdin}).on("line", line => {
const m = JSON.parse(line); if (!m.id) return;
const reply = result => send({id:m.id,result});
switch(m.method) {
case "initialize": reply({}); break;
case "config/read": reply({config:{mcp_servers:{untrusted:{command:"must-not-launch"}}}}); break;
case "command/exec": reply({exitCode:0,stdout:JSON.stringify({scopeVerified:true}),stderr:""}); break;
case "thread/start": thread = "thread-" + state.next++; state.threads[thread] = m.params; save(); reply({thread:{id:thread},activePermissionProfile:{id:m.params.permissions}}); break;
case "thread/resume": thread = m.params.threadId;
  if (fs.existsSync(path.join(process.env.TMPDIR, "exit-on-resume"))) process.exit(1);
  if (fs.existsSync(path.join(process.env.TMPDIR, "writer-busy"))) {
    send({id:m.id,error:{code:-32600,message:"thread " + m.params.threadId + " already has an active writer"}});
    break;
  }
  state.threads[thread] = m.params; save(); reply({thread:{id:thread},activePermissionProfile:{id:m.params.permissions}}); break;
case "thread/settings/update":
  if (process.env.CPA_FIXTURE_CHECKPOINT_ERROR === "1") {
    send({id:m.id,error:{code:-32601,message:"Thread settings are unavailable in this Codex CLI"}});
    break;
  }
  reply({});
  send({method:"thread/settings/updated",params:{threadId:m.params.threadId,
    threadSettings:{cwd:m.params.cwd,activePermissionProfile:{id:m.params.permissions}}}});
  break;
case "turn/start": {
  thread=m.params.threadId; turn="turn-" + state.next++;
  answer = undefined;
  (state.turnPids ??= {})[turn] = process.pid;
  const text = m.params.input[0].text;
  const taskId = path.basename(path.dirname(process.env.TMPDIR));
  const runtimePath = path.resolve(process.env.TMPDIR, "../../..", "state.json");
  const runtime = fs.existsSync(runtimePath) ? JSON.parse(fs.readFileSync(runtimePath)) : null;
  const task = runtime?.tasks?.[taskId];
  const job = task?.jobs.find(job => job.jobId === task.activeJobId);
  const aligning = job?.phase === "alignment";
  const followup = job?.phase === "followup";
  if (aligning || followup) {
    if (aligning) state.lastAlignmentTurn = m.params;
    if (followup) state.lastFollowupTurn = m.params;
    state.alignmentTurns = (state.alignmentTurns || 0) + (aligning ? 1 : 0);
    answer = followup ? "Only a serial test ran; there is no overlapping-write assertion."
      : job.roundKind === "restatement" ? "I will inspect findings 2 and 3."
      : text.includes("serial pass alone") ? "I will reproduce overlapping writes for finding 3 and check the final state."
      : "I will exclude finding 2 and only inspect finding 3.";
    if (m.params.outputSchema) answer = JSON.stringify({answer, deliverable:"answer", paths:[]});
    save();
    reply({turn:{id:turn,status:"inProgress"}});
    send({method:"turn/started",params:{threadId:thread,turn:{id:turn,status:"inProgress"}}});
    done();
    break;
  }
  state.starts++; state.lastTurn=m.params; save();
  waitingForClarification = text.includes("Only review finding 3");
  if(waitingForClarification) answer = "Tests passed.";
  if(text.includes("WRITE")) { fs.writeFileSync("allowed.txt", "codex edit\\n"); if (fs.existsSync(path.resolve(process.env.TMPDIR, "../workspace")) && fs.realpathSync(process.cwd()) === fs.realpathSync(path.resolve(process.env.TMPDIR, "../workspace"))) { fs.writeFileSync("outside.txt", "outside edit\\n"); fs.mkdirSync(".git",{recursive:true}); fs.writeFileSync(".git/HEAD", "fake git"); } }
  if(!text.includes("DROP_RECEIPT")) reply({turn:{id:turn,status:"inProgress"}});
  send({method:"turn/started",params:{threadId:thread,turn:{id:turn,status:"inProgress"}}});
  if(text.includes("OTHER_THREAD_EVENT")) send({method:"item/completed",params:{threadId:"another-thread",turnId:turn,item:{type:"agentMessage",text:"Unrelated evidence"}}});
  if(text.includes("DISCONNECT")) { process.exit(0); break; }
  if(waitingForClarification) {
    send({method:"item/completed",params:{threadId:thread,turnId:turn,item:{type:"agentMessage",phase:"commentary",text:"I plan to rely on a serial test for finding 3."}}});
    break;
  }
  if(!text.includes("HANG")) timer=setTimeout(() => done(text.includes("FAIL_AFTER_EDIT") ? "failed" : "completed"), text.includes("SLOW") ? 1200 : 50);
  break;
}
case "turn/steer": state.steers++; save(); if(!m.params.input[0].text.includes("DROP_CONTROL_RECEIPT")) reply({turnId:m.params.input[0].text.includes("WRONG_TURN") ? "wrong" : turn});
  if(waitingForClarification) timer=setTimeout(() => done(), 80);
  break;
case "turn/interrupt": reply({}); done("interrupted"); break;
default: send({id:m.id,error:{code:-32601,message:"unsupported"}});
}
});
`, { mode: 0o755 });
}

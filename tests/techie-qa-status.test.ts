import test from "node:test"
import assert from "node:assert/strict"
import { parseTechieRunResult, techieStatusLabel, techieStatusTone, isTechieSuccess } from "../lib/techie-status.ts"
import { techieResultDisplay } from "../lib/techie-client.ts"
test("qa statuses recognised, warning, never success, result withheld", () => {
  for (const st of ["qa_pending","qa_reviewing","outcome_unknown"]) {
    const r = parseTechieRunResult({status: st, action_performed: true, result: {x:1}})
    assert.equal(r.status, st); assert.equal(r.actionPerformed, false); assert.equal(r.result, null)
    assert.equal(techieStatusTone(st), "warning"); assert.equal(isTechieSuccess(st), false)
    assert.match(techieResultDisplay(r).headline, /not yet completed|may or may not/)
  }
  assert.equal(techieStatusLabel("qa_pending"), "QA pending")
})
test("malformed approval_id fails closed to null", () => {
  for (const bad of [{}, [], true, 0, -1, 1.5, "abc", "0", null])
    assert.equal(parseTechieRunResult({status:"waiting_for_approval", approval_id: bad}).approvalId, null)
  assert.equal(parseTechieRunResult({status:"waiting_for_approval", approval_id: 7}).approvalId, 7)
})
test("near-miss qa statuses unknown", () => {
  for (const st of ["qa-pending","qa_pending_completed","not_qa_pending"])
    assert.equal(parseTechieRunResult({status: st}).status, "unknown")
})

import { submitTechieObjective, TechieSubmitError } from "../lib/techie-client.ts"
test("unavailable status truthful, never success/result/approval", () => {
  const r = parseTechieRunResult({status:"unavailable", action_performed:true, approval_required:true, approval_id:9, result:{x:1}})
  assert.equal(r.status,"unavailable"); assert.equal(r.actionPerformed,false); assert.equal(r.result,null); assert.equal(r.approvalId,null)
  assert.equal(techieStatusTone("unavailable"),"warning"); assert.equal(isTechieSuccess("unavailable"),false)
  assert.match(techieResultDisplay(r).headline,/unavailable.*nothing was executed/)
  assert.equal(parseTechieRunResult({status:"unavailable_completed"}).status,"unknown")
})
test("pre-forward marked 404 unavailable; undifferentiated 404 + 502/503 outcome unconfirmed", async () => {
  await assert.rejects(
    submitTechieObjective("do x",{fetchImpl: async()=>({ok:false,status:404,headers:{get:(n:string)=>n==="x-workbench-pre-forward"?"route-not-allowed":null},json:async()=>({detail:"no"})})}),
    (e:unknown)=> e instanceof TechieSubmitError && e.kind==="unavailable" && /Nothing was executed/.test(e.message))
  for (const hdrs of [undefined,{get:()=>null},{get:()=>"spoofed"}]) {
    await assert.rejects(
      submitTechieObjective("do x",{fetchImpl: async()=>({ok:false,status:404,headers:hdrs,json:async()=>({detail:"no"})})}),
      (e:unknown)=> e instanceof TechieSubmitError && e.kind==="outcome_unconfirmed" && !/Nothing was executed/.test(e.message) && /Do not resubmit; check Tasks\/Approvals first/.test(e.message))
  }
  for (const code of [502,503]) {
    await assert.rejects(
      submitTechieObjective("do x",{fetchImpl: async()=>({ok:false,status:code,json:async()=>({detail:"no"})})}),
      (e:unknown)=> e instanceof TechieSubmitError && e.kind==="outcome_unconfirmed" && e.status===code && !/Nothing was executed/.test(e.message) && /Do not resubmit; check Tasks\/Approvals first/.test(e.message))
  }
})

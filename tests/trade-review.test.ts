import test from "node:test";
import assert from "node:assert/strict";
import { createHandler } from "../src/http.ts";
import { data } from "./helpers.ts";
const key="synthetic-service-key-minimum-32-characters";
const handler=createHandler({dataset:data,apiKey:key});
async function invoke(payload:unknown, token=key){
  return handler(new Request("http://localhost/v1/trade/review",{method:"POST",
    headers:{"content-type":"application/json","authorization":"Bearer "+token},
    body:JSON.stringify(payload)}),{peer:"127.0.0.1"});
}
test("authenticated common API holds unsupported routes, refuses PII fields and cannot file",async()=>{
  const sample={source:"JP",destination:"DE",mode:"postal",description:"Lithium battery"};
  assert.equal((await invoke(sample,"bad")).status,401);
  assert.equal((await invoke({...sample,address:"private"})).status,422);
  const res=await invoke(sample);
  assert.equal(res.status,200);
  const x=await res.json();
  assert.equal(x.submission,false);
  assert.equal(x.reviewRequired,true);
  assert.deepEqual(x.channels,["EAD","ICS2"]);
  assert.equal(x.status,"hold");
  assert.equal((await (await invoke({...sample,destination:"KP"})).json()).channels.length,0);
});

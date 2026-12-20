import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { VERSION } from "./version.ts";

let running = 0;
export async function tradeReview(input: unknown): Promise<{status:number; data:unknown}> {
  if (running >= 4) return {status:503,data:null};
  running++;
  try {
    return await new Promise(resolve => {
      const filename = fileURLToPath(new URL("../shared/trade_review.py", import.meta.url));
      const proc = spawn("python3", ["-E","-s","-B",filename], {
        env:{PATH:process.env.PATH, LANG:"C.UTF-8"},timeout:5000,
        stdio:["pipe","pipe","ignore"]
      });
      const fail = () => resolve({status:503,data:null});
      proc.on("error",fail);
      proc.stdin.on("error",fail);
      let output = "";
      proc.stdout.setEncoding("utf8").on("data",part=>{
        output+=part;
        if(output.length>65536) proc.kill();
      });
      proc.on("close",code=>{
        if(code===2) return resolve({status:422,data:null});
        if(code!==0) return fail();
        try {
          const data=JSON.parse(output);
          if(data.version!==VERSION || data.submission!==false || data.reviewRequired!==true) return fail();
          resolve({status:200,data});
        } catch { fail(); }
      });
      proc.stdin.end(JSON.stringify(input));
    });
  } finally { running--; }
}

// Generated server-only client. No recipient, address, company or free text fields.
export async function reviewRoute(env, input, fetcher=fetch) {
  const url=new URL(env.TRADE_API_URL);
  if (url.username || url.password || url.search || url.hash || url.pathname!=="/" ||
      !(url.protocol==="https:" || (url.protocol==="http:" && url.hostname==="127.0.0.1")) ||
      !env.TRADE_API_KEY || env.TRADE_API_KEY.length<32) throw Error("TRADE_CONFIG");
  const fields=["source","destination","origin","mode","day","currency","hs","valueMinor","incoterm"];
  const data=Object.fromEntries(fields.filter(k=>input[k]!==undefined).map(k=>[k,input[k]]));
  if(!/^[A-Z]{2}$/.test(data.source)||!/^[A-Z]{2}$/.test(data.destination)
    || Object.values(data).some(x=>typeof x!=="string" && typeof x!=="number")
    || (data.hs!==undefined&&!/^\d{6,12}$/.test(data.hs))
    || (data.mode!==undefined&&!["air","road","rail","sea","postal","unknown"].includes(data.mode))
    || (data.day!==undefined&&!/^\d{4}-\d{2}-\d{2}$/.test(data.day))
    || (data.origin!==undefined&&!/^[A-Z]{2}$/.test(data.origin))
    || (data.currency!==undefined&&!/^[A-Z]{3}$/.test(data.currency))
    || (data.incoterm!==undefined&&!["DDP","DAP"].includes(data.incoterm))
    || (data.valueMinor!==undefined&&!Number.isSafeInteger(data.valueMinor))) throw Error("TRADE_INPUT");
  const res=await fetcher(new URL("/v1/trade/review",url).href,{
    method:"POST",redirect:"error",signal:AbortSignal.timeout(6000),
    headers:{Authorization:"Bearer "+env.TRADE_API_KEY,"Content-Type":"application/json"},
    body:JSON.stringify(data)});
  if(!res.ok)throw Error("TRADE_UNAVAILABLE");
  const result=await res.json();
  if(result.version!=="1.0.0-rc.31" || result.reviewRequired!==true || result.submission!==false ||
     !["hold","review"].includes(result.status)||!Array.isArray(result.channels)||
     !result.channels.every(k=>["EAD","ACE","ICS2"].includes(k))) throw Error("TRADE_VERSION");
  return {version:result.version,channels:result.channels,reviewRequired:true,submission:false,status:result.status};
}

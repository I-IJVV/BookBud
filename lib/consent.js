// Consent is bound to the service receiving the text. Never store the credential here.
const store=require('./store');
const file=require('node:path').join(store.DATA_DIR,'consent.json');
function status(){
  const {baseUrl,apiKey}=require('./llm').resolveConfig();
  const record=store.readJson(file,null);
  return {accepted:!!apiKey && record?.version===1 && record.baseUrl===baseUrl,baseUrl,hasKey:!!apiKey};
}
function allowed(){return status().accepted;}
function set({accepted,baseUrl}){
  const cfg=status();
  if(typeof accepted!=='boolean' || (accepted && (!cfg.hasKey || baseUrl!==cfg.baseUrl)))
    throw Object.assign(Error('请先确认当前模型设置及上传地址'),{status:400});
  store.writeJson(file,accepted?{version:1,baseUrl,at:Date.now()}:null);
  return status();
}
module.exports={allowed,status,set};

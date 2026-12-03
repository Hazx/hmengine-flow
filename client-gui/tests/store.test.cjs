'use strict';
const test=require('node:test'); const assert=require('node:assert/strict');
const fs=require('node:fs'); const path=require('node:path'); const os=require('node:os');
const {Store,portableRoot}=require('../src/store.cjs');
test('数据只写入指定便携目录，配置可独立保存', t=> {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hmflow-store-')); t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const first=new Store(path.join(root,'one','data')); const second=new Store(path.join(root,'two','data'));
  first.save({...first.config,port:2090}); assert.equal(new Store(first.directory).config.port,2090); assert.equal(second.config.port,2079);
});
test('macOS 数据目录在 app 外，不落到 Contents 中',()=> {
  if(process.platform!=='win32') assert.equal(portableRoot('/apps/Flow/HMengine-Flow.app/Contents/MacOS/HMengine-Flow','darwin'),'/apps/Flow');
  else assert.equal(portableRoot('C:\\Apps\\Flow\\HMengine-Flow.app\\Contents\\MacOS\\HMengine-Flow','darwin'),'C:\\Apps\\Flow');
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { rootCertificates } = require('node:tls');
const { encodeLine, decodeLine, hasLineShare } = require('../src/line-share.cjs');
const marker = '##HMFL##', key = Buffer.from('HnxMvFxLaK2fra8CJaZbNXw9xpLpmW72');
const base = { name:'运维线路', host:'server.example', port:8443, password:'密码<&\n secret', sni:'server.example', trust:'system' };
function pack(value, wrongKey = false) {
  const nonce=randomBytes(12), cipher=createCipheriv('aes-256-gcm',wrongKey?Buffer.alloc(32):key,nonce);cipher.setAAD(Buffer.from('HMFL:line:1'));
  const data=Buffer.concat([cipher.update(typeof value==='string'?value:JSON.stringify(value)),cipher.final()]);
  return marker+Buffer.concat([Buffer.from([1]),nonce,data,cipher.getAuthTag()]).toString('base64url')+marker;
}
test('三种TLS信任模式和Unicode密码可加密还原，标记及随机nonce格式稳定',()=>{
  for(const line of [base,{...base,trust:'certificate',certificate:rootCertificates[0]},{...base,trust:'pin',pin:'A'.repeat(43)+'='}]) {
    const a=encodeLine(line),b=encodeLine(line);assert.notEqual(a,b);assert.equal(hasLineShare(a),true);assert.equal(a.startsWith(marker)&&a.endsWith(marker),true);
    assert.deepEqual(decodeLine(a),line);assert.deepEqual(decodeLine(' \n'+a+'\n '),line);assert.ok(!a.includes(line.password));
  }
});
test('使用指定32字节通用密钥及AES-256-GCM，分享只包含线路白名单字段',()=>{
  const text=encodeLine({...base,id:'saved-id',systemProxy:'global',upstream:{password:'not-exported'},privateKey:'not-exported'});
  const body=Buffer.from(text.slice(8,-8),'base64url');assert.equal(body[0],1);
  const d=createDecipheriv('aes-256-gcm',key,body.subarray(1,13));d.setAAD(Buffer.from('HMFL:line:1'));d.setAuthTag(body.subarray(-16));
  const value=JSON.parse(Buffer.concat([d.update(body.subarray(13,-16)),d.final()]));
  assert.deepEqual(value,{type:'hmflow-line',version:1,line:base});assert.ok(!Object.hasOwn(decodeLine(text),'id'));
});
test('nonce、密文、认证标签、版本及错误密钥不能绕过校验',()=>{
  const original=Buffer.from(encodeLine(base).slice(8,-8),'base64url');
  for(const index of [0,1,13,original.length-1]) {const bad=Buffer.from(original);bad[index]^=1;assert.throws(()=>decodeLine(marker+bad.toString('base64url')+marker));}
  assert.throws(()=>decodeLine(pack({type:'hmflow-line',version:1,line:base},true)),/无法解密/);
});
test('只按首尾标记检测，点击导入后严格拒绝截断和非法Base64内容',()=>{
  assert.equal(hasLineShare('普通剪贴板文本'),false);assert.equal(hasLineShare(marker+marker),true);
  for(const text of [marker+marker,marker+'+/='+marker,marker+'A'+marker,encodeLine(base).slice(1),encodeLine(base).slice(0,-1)]) assert.throws(()=>decodeLine(text));
  assert.equal(hasLineShare(marker+'A'.repeat(512*1024)+marker),false);
});
test('已认证的错误JSON、错误载荷类型和非法线路也不能导入',()=>{
  for(const value of ['not json',null,[],{type:'other',version:1,line:base},{type:'hmflow-line',version:2,line:base},{type:'hmflow-line',version:1,line:{...base,port:65536}},{type:'hmflow-line',version:1,line:{...base,trust:'certificate',certificate:'invalid'}}]) assert.throws(()=>decodeLine(pack(value)));
});
test('复制前校验参数并限制字段类型和大小，错误不包含密码内容',()=>{
  for(const line of [null,[],{...base,port:0},{...base,port:'8443'},{...base,password:''},{...base,sni:{}},{...base,host:'https://server.example'},{...base,certificate:'X'.repeat(131072)}]) {
    assert.throws(()=>encodeLine(line),error=>{assert.ok(!error.message.includes(base.password));return /参数无效/.test(error.message);});
  }
});

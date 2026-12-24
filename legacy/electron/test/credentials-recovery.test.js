'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { seal, unseal } = require('../src/auth/credentials');
const { createKeychainRecovery } = require('../src/auth/keychain-recovery');
const binding = 'fixture-server';
const payload = JSON.stringify({ binding, value: { password: 'fixture-only' } });
const record = { version: 2, ciphertext: Buffer.from(payload).toString('base64') };
const transient = () => new Error('safeStorage.decryptStringAsync is temporarily unavailable. Please try again.');

test('async encryption does not automatically retry or invoke legacy compatibility APIs', async () => {
  let calls=0;
  const storage={isAsyncEncryptionAvailable:async()=>true,decryptStringAsync:async()=>{calls++;throw transient();},decryptString:()=>assert.fail('legacy API removed')};
  const before=JSON.stringify(record);
  await assert.rejects(unseal(storage,record,binding),{code:'CREDENTIAL_STORAGE_UNAVAILABLE'});
  assert.equal(calls,1);assert.equal(JSON.stringify(record),before);
});

test('only explicit user recovery retries the original encrypted operation once', async () => {
  let calls=0,recovery=0;
  const storage={isAsyncEncryptionAvailable:async()=>true,decryptStringAsync:async()=>{if(++calls===1)throw transient();return {result:payload};}};
  assert.deepEqual(await unseal(storage,record,binding,{recover:async()=>{recovery++;return true;}}),{password:'fixture-only'});
  assert.equal(calls,2);assert.equal(recovery,1);
  await assert.rejects(unseal(storage,record,'other-server'),/일치하지/);
});

test('cancel and repeated failure retain ciphertext and never store plaintext', async () => {
  let calls=0,notices=0;
  const storage={isAsyncEncryptionAvailable:async()=>true,decryptStringAsync:async()=>{calls++;throw transient();},encryptStringAsync:async()=>{throw transient();}};
  await assert.rejects(unseal(storage,record,binding,{recover:async()=>false}),{code:'CREDENTIAL_STORAGE_UNAVAILABLE'});assert.equal(calls,1);
  await assert.rejects(seal(storage,binding,{password:'fixture-only'},{recover:async()=>true,onFailure:async()=>{notices++;}}),{code:'CREDENTIAL_STORAGE_UNAVAILABLE'});assert.equal(notices,1);
  assert.equal(record.ciphertext,Buffer.from(payload).toString('base64'));
});

test('corrupt ciphertext never triggers system authentication', async () => {
  const storage={isAsyncEncryptionAvailable:async()=>true,decryptStringAsync:async()=>{throw Error('Invalid ciphertext');}};
  await assert.rejects(unseal(storage,record,binding,{recover:()=>assert.fail('must not ask')}),/Invalid ciphertext/);
});

test('system Keychain authentication uses native GUI only after consent and shares concurrent requests', async () => {
  let requests=0,runs=0,release;
  const recover=createKeychainRecovery({platform:'darwin',ask:async details=>{requests++;assert.equal(details.requiredConfirmation,true);return new Promise(resolve=>{release=resolve;});},run:async(command,args,options)=>{runs++;assert.equal(command,'/usr/bin/security');assert.deepEqual(args,['unlock-keychain','-u']);assert(!args.includes('-p'));assert.equal(options.timeout,120000);}});
  const first=recover(),second=recover();assert.equal(runs,0);release(true);assert(await first);assert(await second);assert.equal(requests,1);assert.equal(runs,1);
  const cancel=createKeychainRecovery({platform:'darwin',ask:async()=>false,run:()=>assert.fail('cancelled')});assert.equal(await cancel(),false);
  const win=createKeychainRecovery({platform:'win32',ask:()=>assert.fail('Mac only'),run:()=>assert.fail('Mac only')});assert.equal(await win(),false);
  const denied=createKeychainRecovery({platform:'darwin',ask:async()=>true,run:async()=>{throw Error('cancelled native dialog');}});assert.equal(await denied(),false);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../src/ui/app.js'), 'utf8');

function signinContext(overrides = {}) {
  const context = vm.createContext({ updateRequested: false, loginPending: false, serverLoginPending: false, ...overrides });
  vm.runInContext(source.slice(source.indexOf('function initialNasProfile('), source.indexOf("let loginMode = 'register';")), context);
  return context;
}

test('startup selects the last active NAS before showing an add form', () => {
  const page = signinContext();
  const first = { id: 'first', url: 'https://first.test', user: 'a' };
  const active = { id: 'active', url: 'https://active.test', user: 'b' };
  assert.equal(page.initialNasProfile({ nasProfiles: [first, active], activeProfile: 'active' }), active);
  assert.equal(page.initialNasProfile({ nasProfiles: [first, active], profile: active }), active);
  assert.equal(page.initialNasProfile({ nasProfiles: [first], activeProfile: 'removed' }), first);
  assert.equal(page.initialNasProfile({ nasProfiles: [] }), undefined);
});

test('automatic NAS and server login display progress and release the form on failure', () => {
  const nodes = new Map();
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id, { textContent: '', hidden: false, inert: false, disabled: false });
    return nodes.get(id);
  };
  const page = signinContext({ $, state: { connected: false, nasRestoring: true } });
  vm.runInContext(source.slice(source.indexOf('function drawSigninLoading()'), source.indexOf('const mailUI =')), page);
  page.drawSigninLoading();
  assert.equal($('signin-loading').hidden, false);
  assert.equal($('signin-loading-status').textContent, 'NAS 자동 로그인 중…');
  assert.equal($('login-form').inert, true);
  page.state = { connected: false, serverRestoring: true };
  page.drawSigninLoading();
  assert.equal($('signin-loading-status').textContent, '서버 업데이터 자동 로그인 중…');
  page.state = { connected: false, loginError: '저장된 로그인을 확인하세요.' };
  page.drawSigninLoading();
  assert.equal($('signin-loading').hidden, true);
  assert.equal($('login-form').inert, false);
  page.state = { connected: true, serverRestoring: true };
  page.drawSigninLoading();
  assert.equal($('signin-loading').hidden, true);
});

test('server-only startup keeps the loading panel visible instead of hiding it behind service status', () => {
  const nodes = new Map();
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id, { dataset: {} });
    return nodes.get(id);
  };
  const page = signinContext({ $, state: { usageMode: 'server', serverRestoring: true },
    usageStep: 0, usageConnection: undefined, servicePage: undefined, loginMode: 'register',
    selectedNas: undefined, drawSigninServiceStatus() {} });
  vm.runInContext(source.slice(source.indexOf('function drawConnectionForm()'), source.indexOf('let signinPanelMotion;')), page);
  page.drawConnectionForm();
  assert.equal($('connection-card').hidden, false);
  assert.equal($('signin-service-status').hidden, true);
  assert.equal($('login-title').textContent, '서버 업데이터 자동 로그인 중…');
  page.state.serverRestoring = false;
  page.drawConnectionForm();
  assert.equal($('connection-card').hidden, true);
  assert.equal($('signin-service-status').hidden, false);
});

test('NAS setup exits saved-login mode before showing editable address fields and preserves a registration draft on back navigation', async () => {
  const fields = {
    name: { value: '기존 NAS', disabled: true },
    url: { value: 'https://old.example.test', disabled: true }
  };
  const labels = [{ input: fields.name }, { input: fields.url }];
  const context = vm.createContext({
    loginMode: 'login', selectedNas: { id: 'old' },
    $: id => id === 'usage-address-slot' ? {
      append(...nodes) { assert.deepEqual(nodes, labels); }
    } : id === 'nas-name-label' ? labels[0] : labels[1],
    selectNas(profile) {
      assert.equal(profile, undefined);
      context.loginMode = 'register';
      context.selectedNas = undefined;
      for (const field of Object.values(fields)) {
        field.disabled = false;
        field.value = '';
      }
    },
    placeUsageAccount() {},
    async moveUsageStep(step) {
      assert.equal(step, 4);
      assert.equal(fields.name.disabled, false);
      assert.equal(fields.url.disabled, false);
    }
  });
  vm.runInContext(source.slice(source.indexOf('async function goUsageStage('), source.indexOf('function drawUsage()')), context);
  await context.goUsageStage('nas-address');
  assert.equal(context.loginMode, 'register');
  assert.equal(context.selectedNas, undefined);
  fields.name.value = '새 NAS';
  fields.url.value = 'https://new.example.test';
  await context.goUsageStage('nas-address');
  assert.equal(fields.name.value, '새 NAS');
  assert.equal(fields.url.value, 'https://new.example.test');
});

test('NAS address inputs remain owned by the login form while moved to the setup address step', () => {
  const html = fs.readFileSync(require.resolve('../src/ui/index.html'), 'utf8');
  for (const name of ['name', 'url']) {
    const input = html.match(new RegExp(`<input\\b[^>]*\\bname="${name}"[^>]*>`));
    assert.ok(input, name);
    assert.match(input[0], /\bform="login-form"/u, `${name} must stay in login-form.elements outside the form subtree`);
  }
});

test('parallel account restore and update progress do not replay the login page transition', () => {
  let transitions = 0;
  const page = vm.createContext({ state: { usageMode: 'nas', connected: false, nasRestoring: true },
    editingUsage: false, settingsOpen: false, browserMode: null, servicePage: undefined, mailOpen: false,
    pageChangePending: false, pendingPageState: undefined, pageTransition: undefined,
    $: () => ({ hidden: true }), navigate(callback) { transitions++; callback(); } });
  vm.runInContext(source.slice(source.indexOf('function authenticationPage('), source.indexOf('function navigate(')), page);
  vm.runInContext(source.slice(source.indexOf('function apply(next,'), source.indexOf('  const previous = state;', source.indexOf('function apply(next,'))) + 'state = next; }', page);
  const account = { files: [] };
  page.apply({ ...page.state, serverUpdaterAccount: account, serverRestoring: false });
  for (const status of ['checking', 'downloading', 'current']) page.apply({ ...page.state, update: { status } });
  assert.equal(transitions, 0);
  page.apply({ ...page.state, connected: true, nasRestoring: false }); assert.equal(transitions, 1);
  page.apply({ ...page.state, update: { status: 'current' } }); assert.equal(transitions, 1);
  page.state = { usageMode: 'server', connected: false, serverRestoring: true };
  page.apply({ ...page.state, serverUpdaterAccount: account, serverRestoring: false }); assert.equal(transitions, 2);
});


test('automatic NAS restore exposes cancellation and leaves the saved NAS selected without signing in', async () => {
  const nodes = new Map();
  const $ = id => { if (!nodes.has(id)) nodes.set(id, {textContent:'',addEventListener(type,callback){this[type]=callback;}}); return nodes.get(id); };
  const profile = {id:'saved',url:'https://nas.example.test',user:'user'};
  const next = {usageMode:'nas',connected:false,nasRestoring:false,autoLoginPaused:true,nasProfiles:[profile],activeProfile:'saved'};
  let switched=0, selected;
  const page = signinContext({ $, state:{usageMode:'nas',connected:false,nasRestoring:true}, servicePage:undefined,
    api:{async switchNas(){switched++;return next;},login(){assert.fail('Cancellation must not initiate another login');}},
    busy: (_control, action) => action, apply: value => {page.state=value;}, selectNas: profile => {selected=profile;},notice(){} });
  vm.runInContext(source.slice(source.indexOf('function drawSigninLoading()'), source.indexOf('const mailUI =')), page);
  page.drawSigninLoading(); assert.equal($('signin-cancel-nas').hidden,false);
  vm.runInContext(source.slice(source.indexOf("$('signin-cancel-nas').addEventListener"),source.indexOf('const uiScaleControl =')),page);
  await $('signin-cancel-nas').click();
  assert.equal(switched,1); assert.equal(selected,profile); assert.equal(page.state.connected,false);
  page.drawSigninLoading(); assert.equal($('signin-cancel-nas').hidden,true); assert.equal($('login-form').inert,false);
  page.state = {...next,usageMode:'both',serverRestoring:true};
  page.drawSigninLoading(); assert.equal($('login-form').inert,false);
  page.servicePage = 'server'; page.drawSigninLoading(); assert.equal($('login-form').inert,true);
});

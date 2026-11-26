'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const constants = source.slice(source.indexOf('  const DEFAULT_OPENROUTER_MODEL'), source.indexOf('  const chatTimeFormatter'));
const modelSettings = source.slice(source.indexOf('  const PROVIDER_PRESET_MODELS'), source.indexOf('  function applyTheme('));
const nemotron = 'nvidia/nemotron-3-ultra-550b-a55b:free';
const ernie = 'baidu/ernie-5.5-flash-preview:free';
const deepInfraModel = 'meta-llama/Llama-3.3-70B-Instruct';

function restoreSettings(settings) {
  const elements = new Map();
  function getElementById(id) {
    if (!elements.has(id)) {
      const classes = new Set();
      elements.set(id, {
        classList: {
          toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
          contains: name => classes.has(name),
          add: name => classes.add(name),
          remove: name => classes.delete(name)
        },
        querySelector: () => null,
        style: {},
        options: id === 'settings-model-preset' ? [nemotron, ernie, deepInfraModel].map(value => ({ value })) : []
      });
    }
    return elements.get(id);
  }
  const context = vm.createContext({
    LocalDB: { getSettings: () => settings },
    document: { getElementById, querySelectorAll: () => [] },
    applyTheme() {},
    updateWebBridgeStatus() {}
  });
  vm.runInContext(constants + modelSettings + `
    renderCustomModelsInSelects = () => {};
    loadSettingsIntoUI();
    this.models = settingsProviderModels;
  `, context);
  return { visible: getElementById('settings-model-preset').value, remembered: context.models };
}

test('reloading settings displays the saved chat model and restores inactive provider choices', () => {
  const { visible, remembered } = restoreSettings({
    provider: 'openrouter', model: ernie, lastOpenRouterModel: ernie, lastDeepInfraModel: deepInfraModel
  });
  assert.equal(visible, ernie);
  assert.equal(remembered.deepinfra, deepInfraModel);
});

test('the restored model matches the active inference model when the remembered choice is stale', () => {
  const { visible } = restoreSettings({
    provider: 'openrouter', model: ernie, lastOpenRouterModel: nemotron
  });
  assert.equal(visible, ernie);
});

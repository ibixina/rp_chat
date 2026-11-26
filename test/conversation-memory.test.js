'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ConversationMemory = require('../conversation-memory');

const source = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
const promptSource = section('  const DEFAULT_SYSTEM_PROMPT_TEMPLATE', '  function isWebBridgeExtensionAvailable');
const summarySource = section('  function applyMemoryDelta', '  async function triggerGroupMemorySummarization');
const emptyDelta = { scene: null, relationship: null, upsert: [], remove: [] };
const messages = count => Array.from({ length: count }, (_, index) => ({
  id: 'turn-' + index, sender: index % 2 ? 'user' : 'persona', text: 'A message about the cinema, number ' + index
}));

test('keeps nearby dialogue within budget and recalls older details selectively', () => {
  const prepare = vm.runInNewContext(promptSource + '\npreparePromptMessages', { ConversationMemory });
  const memory = [
    '## 8. Current scene & location\nThey are at the cinema.',
    '### [KEY NARRATIVE MILESTONES & ESTABLISHED FACTS]',
    '- Jo likes a text on arrival.',
    ...Array(300).fill('- An unrelated detour about flower pots with an elaborate backstory.')
  ].join('\n');
  const chat = messages(40).map(message => ({ ...message, text: message.text.repeat(3) }));
  chat.push({ sender: 'user', text: 'What did Jo ask for?' });
  const prompt = prepare({ name: 'Nell', storyMemory: memory, systemPrompt: 'Speak as {name}.' }, chat, { contextBudget: 1500 });
  assert.ok(prompt.length > 20);
  assert.equal(prompt.at(-1).content, chat.at(-1).text);
  assert.equal(prompt.at(-2).content, chat.at(-2).text);
  assert.ok(prompt.reduce((sum, message) => sum + Math.ceil(message.content.length / 3.5) + 4, 0) <= 1500);
  assert.match(prompt[0].content, /They are at the cinema\./);
  assert.match(prompt[0].content, /Jo likes a text on arrival/);
  assert.doesNotMatch(prompt[0].content, /flower pots/);
  chat.at(-1).text = 'Just sit with me.';
  assert.doesNotMatch(prepare({ name: 'Nell', storyMemory: memory }, chat, {})[0].content, /Jo likes a text/);
});

test('rescheduling a plan edits its stored entry and retains other legacy material', () => {
  const memory = '## Earlier scene\nThey fixed the cinema bell.\n\n## 10. Pending / next beats\n- Meet Jo on Friday at the side door.\n- Book a projectionist.';
  const { entries } = ConversationMemory.buildSummaryInput(memory, 'Jo rescheduled to Saturday.');
  const plan = entries.find(entry => entry.text.includes('Friday'));
  const other = entries.find(entry => entry.text.includes('projectionist'));
  const updated = ConversationMemory.applyDelta(memory,
    JSON.stringify({ ...emptyDelta, upsert: [{ id: plan.id, text: 'Meet Jo on Saturday at the loading bay.' }] }), entries);
  assert.match(updated, /Saturday at the loading bay/);
  assert.doesNotMatch(updated, /Friday/);
  assert.match(updated, /fixed the cinema bell/);
  assert.equal(ConversationMemory.buildSummaryInput(updated, '').entries.find(entry => entry.text.includes('projectionist')).id, other.id);
  assert.equal(ConversationMemory.applyDelta(memory, '{"scene":null}', entries), null);
  assert.equal(ConversationMemory.applyDelta(memory, JSON.stringify({ ...emptyDelta, remove: ['missing'] }), entries), null);
});

function syncFixture(chat, persona) {
  const requests = [];
  const snapshots = [];
  let complete;
  const database = {};
  const summarize = vm.runInNewContext(promptSource + summarySource + '\ntriggerMemorySummarization', {
    ConversationMemory, memorySummarizingState: {}, updateMemorySummarizingUI() {}, logEvent() {},
    activePersonaId: null, window: { location: { origin: 'http://localhost' } },
    streamAiCompletion(prompt) {
      requests.push(prompt.at(-1).content);
      return new Promise(resolve => { complete = resolve; });
    },
    LocalDB: {
      getRaw: () => database,
      getPersona: () => persona,
      getMessages: () => chat,
      updateMemory(id, memory, messageId) {
        snapshots.push(messageId);
        persona.storyMemory = memory;
        chat.find(message => message.id === messageId).memorySnapshot = memory;
      },
      updatePersona: (id, updates) => Object.assign(persona, updates)
    }
  });
  return { summarize: () => summarize(persona, chat, { model: 'test-model' }), requests, snapshots, respond: value => complete(value) };
}

test('memory only advances through the exact captured batch and retries malformed output', async () => {
  const chat = messages(12);
  const persona = { id: 'nell', name: 'Nell' };
  const { summarize, requests, snapshots, respond } = syncFixture(chat, persona);
  const first = summarize();
  chat.push({ id: 'later', sender: 'persona', text: 'Late reply about the brass bell.' });
  respond('Here is a summary in prose.');
  await first;
  assert.equal(persona.lastMemorySyncMessageId, undefined);

  chat.pop();
  const second = summarize();
  chat.push({ id: 'later', sender: 'persona', text: 'Late reply about the brass bell.' });
  respond(JSON.stringify({ ...emptyDelta, scene: 'Closing the cinema.' }));
  await second;
  assert.doesNotMatch(requests[1], /brass bell/);
  assert.equal(persona.lastMemorySyncMessageId, 'turn-11');
  assert.equal(persona.lastSyncedMessageCount, 12);
  assert.deepEqual(snapshots, ['turn-11']);

  const third = summarize();
  assert.match(requests[2], /Late reply/);
  chat[12].text = 'Edited while the summary was in progress.';
  respond(JSON.stringify(emptyDelta));
  await third;
  assert.equal(persona.lastMemorySyncMessageId, 'turn-11');
});

test('uses the latest remaining snapshot when regeneration removes a checkpoint', () => {
  const chat = messages(14);
  chat[4].memorySnapshot = '';
  assert.equal(ConversationMemory.syncStart({ lastMemorySyncMessageId: 'turn-10', lastSyncedMessageCount: 11 }, chat), 11);
  assert.equal(ConversationMemory.syncStart({ lastMemorySyncMessageId: 'turn-10', lastSyncedMessageCount: 11 }, chat.slice(0, 9)), 5);
  assert.equal(ConversationMemory.syncStart({ lastSyncedMessageCount: 8 }, messages(10)), 8);
});

test('continuing an older reply uses the conversation and memory at that reply', async () => {
  const chat = messages(5);
  chat[0].memorySnapshot = 'Memory from before the target';
  chat[2].text = 'The bell rings.';
  chat[3].memorySnapshot = 'Memory from after the target';
  let prompt;
  let bridge;
  const continuation = vm.runInNewContext(
    section('  function joinContinuation', '  // Periodic Status Refresh') + '\ncontinuePersonaMessage', {
      activePersonaId: 'nell', generatingPersonas: {}, generationControllers: {}, activeStreamingState: {},
      AbortController, window: { location: { origin: 'http://localhost' } },
      updateGenerationControls() {}, showTypingIndicator() {}, updateHeaderStatus() {}, scrollToBottom() {},
      scheduleStreamingRender() {}, renderCurrentMessageBatch() {}, showAlertDialog: assert.fail,
      LocalDB: {
        getSettings: () => ({}),
        getMessages: () => chat,
        getPersona: () => ({ storyMemory: 'Memory from after the target' }),
        getEffectiveMemory: (id, history) => history.findLast(message => message.memorySnapshot).memorySnapshot,
        updateMessage: (id, messageId, updates) => Object.assign(chat.find(message => message.id === messageId), updates)
      },
      preparePromptMessages: (persona, history) => ({ memory: persona.storyMemory, ids: history.map(message => message.id) }),
      streamAiCompletion: (messages, settings, onChunk, retry, context) => {
        prompt = messages;
        bridge = context;
        return 'Jo comes in.';
      }
    }
  );
  await continuation(chat[2], { classList: { add() {} } });
  assert.equal(prompt.memory, 'Memory from before the target');
  assert.deepEqual(Array.from(prompt.ids), ['turn-0', 'turn-1', 'turn-2']);
  assert.match(bridge.threadId, /:continue:turn-2$/);
  assert.equal(chat[2].text, 'The bell rings.\n\nJo comes in.');
});

test('an explicitly empty personal memory snapshot clears older memory', () => {
  const storedMessages = messages(4);
  storedMessages[0].memorySnapshot = 'An older fact';
  storedMessages[2].memorySnapshot = '';
  const database = { messages: { nell: storedMessages }, personas: [{ id: 'nell', initialStoryMemory: 'Starting memory' }] };
  const getMemory = vm.runInNewContext(
    '({' + section('    getEffectiveMemory(personaId', '    updateMemory(personaId') + '}).getEffectiveMemory'
  );
  assert.equal(getMemory.call({ getRaw: () => database }, 'nell'), '');
});

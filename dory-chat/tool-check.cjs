'use strict';
// Reads, repairs and checks the arguments Dory writes for a tool.
// Every problem is thrown as a ToolInputError whose text is written for Dory, so the reply can carry on
// with a corrected call instead of ending.
class ToolInputError extends Error {}
const object = x => !!x && typeof x === 'object' && !Array.isArray(x);
const fail = message => { throw new ToolInputError(message); };
const MAX_ARGUMENT_CHARS = 1048576;

function checkArgs(x, depth = 0) {
  if (depth > 10) fail('Tool arguments are nested too deeply.');
  if (typeof x === 'number' && !Number.isFinite(x)) fail('Tool numbers must be finite.');
  if (x && typeof x === 'object') {
    for (const [k, v] of Object.entries(x)) {
      if (['__proto__', 'constructor', 'prototype'].includes(k)) fail('Invalid tool argument name.');
      checkArgs(v, depth + 1);
    }
  }
}
function parseArgs(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_ARGUMENT_CHARS) fail('The tool input is too large. Send it in smaller parts.');
  let args;
  try { args = JSON.parse(raw || '{}'); } catch { fail('Incomplete tool arguments. No action taken.'); }
  if (!object(args)) fail('Tool input must be an object.');
  checkArgs(args);
  return args;
}

const typesOf = schema => Array.isArray(schema?.type) ? schema.type : schema?.type ? [schema.type] : [];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const brief = v => { const s = typeof v === 'string' ? JSON.stringify(v) : JSON.stringify(v) ?? String(v); return s.length > 80 ? s.slice(0, 77) + '…' : s; };

// Only slips with one possible meaning are repaired: "5" for 5, "true" for true, POWERSHELL for powershell,
// a JSON list sent as text, or an empty optional field.
function repair(value, schema, depth = 0) {
  if (!object(schema) || depth > 10) return value;
  const types = typesOf(schema);
  if (typeof value === 'string' && types.length && !types.includes('string')) {
    const text = value.trim();
    if (types.includes('integer') && /^[+-]?\d{1,15}$/.test(text)) value = Number(text);
    else if (types.includes('number') && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) value = Number(text);
    else if (types.includes('boolean') && /^(?:true|false)$/i.test(text)) value = text.toLowerCase() === 'true';
    else if (types.includes('null') && /^null$/i.test(text)) value = null;
    else if (types.includes('array') || types.includes('object')) {
      let parsed;
      try { parsed = JSON.parse(text); } catch {}
      if (types.includes('array') && Array.isArray(parsed)) value = parsed;
      else if (types.includes('object') && object(parsed)) value = parsed;
      else if (types.includes('array') && text && typesOf(schema.items).includes('string')) value = [value];
    }
  } else if (types.length === 1 && types[0] === 'string' && (typeof value === 'number' || typeof value === 'boolean')) {
    value = String(value);
  }
  if (typeof value === 'string' && Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    const wanted = value.trim().toLowerCase(), hits = schema.enum.filter(x => typeof x === 'string' && x.toLowerCase() === wanted);
    if (hits.length === 1) value = hits[0];
  }
  if (Array.isArray(value) && object(schema.items)) return value.map(v => repair(v, schema.items, depth + 1));
  if (object(value) && object(schema.properties)) {
    const out = {}, required = new Set(schema.required || []);
    for (const [k, v] of Object.entries(value)) {
      const field = Object.hasOwn(schema.properties, k) ? schema.properties[k] : undefined;
      const optional = field && !required.has(k), kinds = typesOf(field);
      if (optional && v === null && kinds.length && !kinds.includes('null')) continue;
      if (optional && v === '' && (field.minLength > 0 || field.enum || (kinds.length && !kinds.includes('string')))) continue;
      out[k] = field ? repair(v, field, depth + 1) : v;
    }
    return out;
  }
  return value;
}
// Kept for callers that decode Dory's own call markup, where every value starts as text.
function typedMarkup(args, schema) {
  const result = repair({...args}, schema);
  checkArgs(result);
  return result;
}

function validateSchema(value, schema, label = 'tool input', depth = 0) {
  if (!object(schema) || depth > 12) return;
  const types = typesOf(schema);
  const matches = t => t === 'null' ? value === null : t === 'array' ? Array.isArray(value) : t === 'object' ? object(value) :
    t === 'integer' ? Number.isSafeInteger(value) : t === 'number' ? typeof value === 'number' && Number.isFinite(value) : typeof value === t;
  if (types.length && !types.some(matches)) fail('Wrong type for ' + label + ': expected ' + types.join(' or ') + ', got ' + brief(value) + '.');
  if (schema.enum && !schema.enum.some(x => same(x, value))) fail('Invalid value for ' + label + ': ' + brief(value) + '. Use one of: ' + schema.enum.slice(0, 40).map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(', ') + '.');
  if (Object.hasOwn(schema, 'const') && !same(schema.const, value)) fail('Invalid value for ' + label + ': it must be ' + brief(schema.const) + '.');
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) fail(label + (value.length ? ' is too short' : ' is empty') + '. It needs at least ' + schema.minLength + ' character' + (schema.minLength === 1 ? '' : 's') + '.');
    if (schema.maxLength !== undefined && value.length > schema.maxLength) fail(label + ' is too long: ' + value.length + ' characters, the limit is ' + schema.maxLength + '.');
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) fail('Out of range: ' + label + ' must be at least ' + schema.minimum + '.');
    if (schema.maximum !== undefined && value > schema.maximum) fail('Out of range: ' + label + ' must be at most ' + schema.maximum + '.');
  }
  if (Array.isArray(value)) {
    if ((schema.minItems !== undefined && value.length < schema.minItems) || (schema.maxItems !== undefined && value.length > schema.maxItems)) fail('Invalid list length for ' + label + '.');
    if (object(schema.items)) value.forEach((v, i) => validateSchema(v, schema.items, label + '[' + i + ']', depth + 1));
  } else if (object(value)) {
    for (const k of schema.required || []) if (!Object.hasOwn(value, k)) fail('Missing tool argument: ' + k + '.');
    for (const [k, v] of Object.entries(value)) {
      if (schema.additionalProperties === false && !Object.hasOwn(schema.properties || {}, k)) {
        const known = Object.keys(schema.properties || {});
        fail('Unknown tool argument: ' + k + '.' + (known.length ? ' Known arguments: ' + known.slice(0, 40).join(', ') + '.' : ' This tool takes no arguments.'));
      }
      validateSchema(v, schema.properties?.[k], k, depth + 1);
    }
  }
}

// Some Dory builds return native template text instead of OpenAI tool deltas.
// Recognise only a complete, standalone Dory call, never text embedded in prose.
function xmlCall(text) {
  const m = /^<tool_call>\s*<function=([a-zA-Z0-9_-]{1,64})>([\s\S]*?)<\/function>\s*<\/tool_call>$/.exec(text.trim());
  if (!m) return null;
  const args = Object.create(null);
  let rest = m[2].trim();
  while (rest) {
    const p = /^<parameter=([\w-]{1,100})>([\s\S]*?)<\/parameter>/.exec(rest);
    if (!p || Object.hasOwn(args, p[1]) || /<\/?(?:tool_call|function|parameter)[=>]/.test(p[2])) fail('Invalid tool markup.');
    args[p[1]] = p[2].replace(/^\r?\n|\r?\n$/g, '');
    rest = rest.slice(p[0].length).trim();
  }
  return {name: m[1], raw: JSON.stringify(args), markup: true};
}
// Dory sometimes writes the call as JSON, bare or in a code block. Accept it only when the whole message is
// that one call and it names a tool that is on offer, so examples in prose never run.
function jsonCall(text, names) {
  let body = text.trim();
  const fence = /^```(?:json|tool_call|tool)?\s*\n([\s\S]*?)\n?```$/.exec(body);
  if (fence) body = fence[1].trim();
  if (!body.startsWith('{') || !body.endsWith('}')) return null;
  let value;
  try { value = JSON.parse(body); } catch { return null; }
  if (object(value?.function)) value = value.function;
  if (!object(value)) return null;
  const name = value.name ?? value.tool ?? value.tool_name ?? value.function;
  let args = value.arguments ?? value.parameters ?? value.args ?? value.input;
  if (typeof name !== 'string' || !names.includes(name)) return null;
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { return null; } }
  if (args === undefined) args = {};
  return object(args) ? {name, raw: JSON.stringify(args), markup: true} : null;
}
// While text arrives: could this still turn into one of the two call forms above?
function mayBecomeCall(text) {
  const t = text.trimStart();
  if (!t) return true;
  if ('<tool_call>'.startsWith(t) || t.startsWith('<tool_call>')) return true;
  let body = t;
  if (t[0] === '`') {
    if (/^`{1,2}$/.test(t)) return true;
    const m = /^```([a-z_]*)(\s*)([\s\S]*)$/.exec(t);
    if (!m) return false;
    if (!m[2]) return ['json', 'tool_call', 'tool', ''].some(x => x.startsWith(m[1]));
    if (!['json', 'tool_call', 'tool', ''].includes(m[1])) return false;
    body = m[3];
    if (!body) return true;
  }
  if (body[0] !== '{') return false;
  const rest = body.slice(1).trimStart();
  if (!rest) return true;
  return ['"name"', '"tool"', '"tool_name"', '"function"'].some(k => k.startsWith(rest) || rest.startsWith(k));
}
// Remove call markup from text that is about to be shown as an answer.
function withoutMarkup(text) {
  return text.replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|$)/g, '').replace(/<\/?(?:tool_call|think)>/g, '').trim();
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}

module.exports = {ToolInputError, object, checkArgs, parseArgs, repair, typedMarkup, validateSchema, xmlCall, jsonCall, mayBecomeCall, withoutMarkup, canonical, brief};

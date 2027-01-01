const test = require('node:test');
const assert = require('node:assert/strict');
const seedSkills = require('../lib/starter-skills.js');

test('seed skills are well-formed and have unique ids', () => {
  assert.ok(Array.isArray(seedSkills));
  assert.ok(seedSkills.length >= 7);
  const ids = new Set();
  for (const skill of seedSkills) {
    assert.equal(typeof skill.id, 'string');
    assert.ok(skill.id.trim());
    assert.ok(!ids.has(skill.id), `duplicate seed skill id: ${skill.id}`);
    ids.add(skill.id);

    assert.equal(typeof skill.name, 'string');
    assert.ok(skill.name.trim() && skill.name.length <= 80);
    assert.equal(typeof skill.description, 'string');
    assert.ok(skill.description.trim().length > 0 && skill.description.length <= 200);
    assert.doesNotMatch(skill.description, /[\r\n]/, `skill description must be single-line: ${skill.id}`);
    assert.equal(typeof skill.instructions, 'string');
    assert.ok(skill.instructions.trim() && skill.instructions.length <= 20000);
    assert.equal('starterPrompts' in skill, false);
    assert.equal('source' in skill, false);
  }
  for (const expectedId of [
    'skill-website-builder',
    'skill-copy-editor',
    'skill-code-reviewer',
    'skill-readability-consultant',
    'skill-research-citations',
    'skill-document-writer',
    'skill-data-analyst',
  ]) {
    assert.ok(ids.has(expectedId), `missing built-in skill: ${expectedId}`);
  }
  const website = seedSkills.find((skill) => skill.id === 'skill-website-builder');
  assert.match(website.instructions, /\[\*\*Open index\.html\*\*\]\(file:\/\//);
  assert.match(website.instructions, /Do not give only a plain path/i);
  assert.doesNotMatch(website.instructions, /for example "newProjectDir\/index\.html"/);
  const copyEdit = seedSkills.find((skill) => skill.id === 'skill-copy-editor');
  assert.match(copyEdit.instructions, /HTML report/i);
  assert.match(copyEdit.instructions, /Never edit the original document/i);
  assert.match(copyEdit.instructions, /duplicated words/i);
  assert.match(copyEdit.instructions, /clarity, flow, and continuity/i);
});

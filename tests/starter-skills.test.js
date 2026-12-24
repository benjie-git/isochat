const test = require('node:test');
const assert = require('node:assert/strict');
const seedSkills = require('../starter-skills.js');

test('seed skills are well-formed and have unique ids', () => {
  assert.ok(Array.isArray(seedSkills));
  assert.ok(seedSkills.length >= 2);
  const ids = new Set();
  for (const skill of seedSkills) {
    assert.equal(typeof skill.id, 'string');
    assert.ok(skill.id.trim());
    assert.ok(!ids.has(skill.id), `duplicate seed skill id: ${skill.id}`);
    ids.add(skill.id);

    assert.equal(typeof skill.name, 'string');
    assert.ok(skill.name.trim() && skill.name.length <= 80);
    assert.equal(typeof skill.description, 'string');
    assert.ok(skill.description.length <= 240);
    assert.equal(typeof skill.instructions, 'string');
    assert.ok(skill.instructions.trim() && skill.instructions.length <= 20000);
    assert.equal('starterPrompts' in skill, false);
    assert.equal('source' in skill, false);
  }
  assert.ok(ids.has('skill-build-a-website'));
  assert.ok(ids.has('skill-copy-edit-screenplay'));
  const copyEdit = seedSkills.find((skill) => skill.id === 'skill-copy-edit-screenplay');
  assert.match(copyEdit.instructions, /HTML report/i);
  assert.match(copyEdit.instructions, /Never edit the original script/i);
  assert.match(copyEdit.instructions, /duplicated words/i);
  assert.match(copyEdit.instructions, /clarity, flow, and continuity/i);
});

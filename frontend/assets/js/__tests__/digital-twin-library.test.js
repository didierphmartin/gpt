const assert = require('assert');
const { DigitalTwinLibrary } = require('../digital-twin-library.js');

const rows = DigitalTwinLibrary.rowsFromResponse({ data: [
    { id: 3, name: 'zeta', kind: 'twin', updated_at: 'u3', extra: 1 },
    { id: 1, name: 'Alpha', kind: 'twin', updated_at: 'u1' },
    { id: 2, name: 'plain', kind: 'workflow', updated_at: 'u2' },
    { id: 4, name: 'beta', kind: 'twin' },
] });
assert.deepStrictEqual(rows, [
    { id: 1, name: 'Alpha', updated_at: 'u1' },
    { id: 4, name: 'beta', updated_at: null },
    { id: 3, name: 'zeta', updated_at: 'u3' },
]);
assert.deepStrictEqual(DigitalTwinLibrary.rowsFromResponse({}), []);
assert.deepStrictEqual(DigitalTwinLibrary.rowsFromResponse(null), []);
assert.deepStrictEqual(DigitalTwinLibrary.rowsFromResponse([{ id: 5, name: 'x', kind: 'twin' }]),
    [{ id: 5, name: 'x', updated_at: null }]);
const two = [{ id: 1, name: 'A' }, { id: 4, name: 'B' }];
assert.strictEqual(DigitalTwinLibrary.pickTwin(two, '4').id, 4);
assert.strictEqual(DigitalTwinLibrary.pickTwin(two, null).id, 1);
assert.strictEqual(DigitalTwinLibrary.pickTwin(two, '99').id, 1);   // the last one was deleted
assert.strictEqual(DigitalTwinLibrary.pickTwin([], '4'), null);
console.log('digital-twin-library: ok');

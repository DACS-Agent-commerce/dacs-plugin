import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

test('output follow-ups have distinct positive local case numbers', () => {
  const file = 'untrusted-output-surfaces.test.mjs';
  const text = readFileSync(new URL(file, import.meta.url), 'utf8');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const rows = source.statements.filter(ts.isVariableStatement).flatMap(statement => statement.declarationList.declarations)
    .find(declaration => declaration.name.getText() === 'FOLLOW_UP_ROWS')?.initializer;
  assert.ok(rows && ts.isArrayLiteralExpression(rows));
  const numbers = new Set();
  for (const row of rows.elements) {
    const value = row.properties.find(property => property.name.getText() === 'caseNumber')?.initializer;
    assert.ok(value && ts.isNumericLiteral(value), 'local case number required');
    const number = Number(value.text);
    assert.ok(Number.isSafeInteger(number) && number > 0 && !numbers.has(number));
    numbers.add(number);
  }
});

import { describe, it, expect } from 'vitest';
import { MAX_DATASET_NAME_LENGTH, validateDatasetName } from '../utils';

/**
 * Dialog-side name validation.
 *
 * The bug this pins: the dialogs enforced an ASCII-only character class while
 * the backend tests Rust's `char::is_alphanumeric`, which is Unicode-aware. So
 * names ZFS and the backend accept — `CAFÉ_2026`, `Ökonomie`, `納品` — were
 * refused by a dialog that simply would not let the button be pressed. There was
 * no error to read and nothing to appeal to; the name was unavailable for no
 * reason the app gave.
 *
 * What is left is only what is true everywhere and costs nothing to check. The
 * backend validates every call anyway and its message is what the dialogs show,
 * which is the same bargain `PromptDialog` already makes for file names.
 */
describe('validateDatasetName', () => {
  it('accepts the ordinary names', () => {
    expect(validateDatasetName('HEATED_RIVALRY').valid).toBe(true);
    expect(validateDatasetName('2026').valid).toBe(true);
    expect(validateDatasetName('HR_media.v2').valid).toBe(true);
    expect(validateDatasetName('sh0470-comp').valid).toBe(true);
  });

  it('accepts non-ASCII letters, which the backend accepts too', () => {
    // THE regression. Rust's is_alphanumeric() says yes to every one of these.
    expect(validateDatasetName('CAFÉ_2026').valid).toBe(true);
    expect(validateDatasetName('Ökonomie').valid).toBe(true);
    expect(validateDatasetName('納品').valid).toBe(true);
  });

  it('rejects an empty name', () => {
    expect(validateDatasetName('')).toEqual({ valid: false, error: 'Name cannot be empty' });
  });

  it('rejects a path separator — that is the dataset separator, not a name', () => {
    expect(validateDatasetName('a/b').valid).toBe(false);
    expect(validateDatasetName('a/b').error).toMatch(/\//);
  });

  it('rejects a leading hyphen, which every ZFS command would read as a flag', () => {
    expect(validateDatasetName('-rf').valid).toBe(false);
    // Only LEADING: a hyphen inside a name is ordinary.
    expect(validateDatasetName('a-b').valid).toBe(true);
  });

  it('bounds the length', () => {
    expect(validateDatasetName('x'.repeat(MAX_DATASET_NAME_LENGTH)).valid).toBe(true);
    expect(validateDatasetName('x'.repeat(MAX_DATASET_NAME_LENGTH + 1)).valid).toBe(false);
  });

  it('leaves the rest to the backend rather than guessing at its rule', () => {
    // Spaces, shell metacharacters and `..` are all refused by the backend with
    // a message the dialogs surface. Duplicating those rules here is exactly how
    // the ASCII class came to be wrong and stayed wrong.
    expect(validateDatasetName('has space').valid).toBe(true);
    expect(validateDatasetName('a..b').valid).toBe(true);
  });
});

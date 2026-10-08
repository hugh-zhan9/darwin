/** A model is a single provider identifier, never a CLI argument or configuration fragment. */
export function modelName(value: unknown): string {
  if (typeof value !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N}._:/@+\[\]-]{0,255}$/u.test(value)) throw new Error('模型名称须为 1～256 字符的单个模型 ID 或别名。');
  return value;
}

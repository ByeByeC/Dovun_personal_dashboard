import { runtimeEnv } from '../../shared/runtime-env.js';

// 统一图谱默认开启；DOVUN_MEMORY_GRAPH=0/off/false 可显式关闭，没有设置页入口。
// 关闭时：读路径不看新列，助手不做实体扩展，实际请求与改造前逐字节相同；数据层与用户决议保留。

let override: boolean | null = null;

const disabled = (value: string | undefined) => ['0', 'off', 'false'].includes(value?.toLowerCase() ?? '');

export function memoryGraphEnabled(): boolean {
  if (override !== null) return override;
  return !disabled(runtimeEnv('MEMORY_GRAPH'));
}

/** 进程级覆盖，给测试和临时诊断用。传 null 回到环境变量。 */
export function setMemoryGraphEnabled(value: boolean | null) {
  override = value;
}

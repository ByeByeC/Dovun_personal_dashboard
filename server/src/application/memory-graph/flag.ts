import { runtimeEnv } from '../../shared/runtime-env.js';

// 统一图谱开关（工作项 #128）。默认关闭，只由运行环境打开，没有设置页入口。
// 关闭时：读路径不看新列，助手不做实体扩展，实际请求与改造前逐字节相同；数据层与用户决议保留。

let override: boolean | null = null;

const enabled = (value: string | undefined) => value === '1' || value?.toLowerCase() === 'on' || value?.toLowerCase() === 'true';

export function memoryGraphEnabled(): boolean {
  if (override !== null) return override;
  return enabled(runtimeEnv('MEMORY_GRAPH'));
}

/** 进程级覆盖，给测试和临时诊断用。传 null 回到环境变量。 */
export function setMemoryGraphEnabled(value: boolean | null) {
  override = value;
}

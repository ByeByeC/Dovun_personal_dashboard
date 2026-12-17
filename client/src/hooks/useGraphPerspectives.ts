import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api.js';

export type GraphPerspective = 'all' | 'work' | 'study' | 'personal';
type GraphCapabilities = { perspectives: GraphPerspective[] };

/** 图谱视角能力以服务端声明为准；未加载或读取失败时不暴露个人入口。 */
export function useGraphPerspectives() {
  const query = useQuery<GraphCapabilities>({
    queryKey: ['knowledge-graph-capabilities'],
    queryFn: () => api<GraphCapabilities>('/api/v1/knowledge/graph/capabilities'),
  });
  return query.data?.perspectives ?? [];
}

"use client";

import { useInfiniteQuery } from "@tanstack/react-query";
import { PageSchema } from "@wb/types";
import type { z } from "zod";
import { usePlatform } from "@wb/core/platform/react";
import type { PlatformQuery } from "@wb/core/platform/client";

/** A keyset-paged platform list: pages of `{items, nextCursor}`, next page sent as `before`. */
export function usePagedList<S extends z.ZodType>(path: string, query: PlatformQuery, item: S, limit = 50) {
  const client = usePlatform();
  const q = useInfiniteQuery({
    queryKey: ["platform", path, query, limit],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => PageSchema(item).parse(await client.get<unknown>(path, { ...query, limit, before: pageParam })),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const items = (q.data?.pages.flatMap((p) => p.items) ?? []) as z.infer<S>[];
  return {
    items,
    loading: q.isPending,
    error: q.error,
    hasMore: !!q.hasNextPage,
    loadingMore: q.isFetchingNextPage,
    loadMore: () => void q.fetchNextPage(),
  };
}

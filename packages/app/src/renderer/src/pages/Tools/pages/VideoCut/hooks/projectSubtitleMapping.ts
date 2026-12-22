export interface ProjectSubtitle {
  content: string;
  index: number | null;
}

export interface SegmentSubtitle {
  content: string;
  sourceId: string | null;
}

interface IdentifiedSegment {
  id: string;
}

/** Convert runtime subtitle links into stable LLC segment positions. */
export function serializeProjectSubtitles<T extends IdentifiedSegment>(
  subtitles: SegmentSubtitle[],
  segments: T[],
): ProjectSubtitle[] {
  return subtitles.map(({ sourceId, content }) => {
    const index = sourceId === null ? -1 : segments.findIndex((segment) => segment.id === sourceId);
    return { index: index >= 0 ? index : null, content };
  });
}

/** Restore LLC subtitle positions as runtime segment ID links. */
export function restoreProjectSubtitles<T extends IdentifiedSegment>(
  subtitles: ProjectSubtitle[],
  segments: T[],
): SegmentSubtitle[] {
  return subtitles.map(({ index, content }) => {
    const segment = Number.isInteger(index) && index !== null && index >= 0 ? segments[index] : undefined;
    return { sourceId: segment?.id ?? null, content };
  });
}

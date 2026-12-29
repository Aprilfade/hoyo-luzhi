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

interface ValidatedProjectSegment {
  start: number;
  end?: number;
  name: string;
  tags?: unknown;
}


export interface ValidatedProjectData {
  cutSegments: ValidatedProjectSegment[];
  subtitles: ProjectSubtitle[];
}

/** Validate the complete LLC payload before replacing the currently open project. */
export function validateProjectData(value: unknown): ValidatedProjectData {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid LLC project object");
  }

  const project = value as Record<string, unknown>;
  if (!Array.isArray(project.cutSegments)) {
    throw new Error("Invalid LLC cutSegments");
  }

  const cutSegments = project.cutSegments.map((segment) => {
    if (!segment || typeof segment !== "object" || Array.isArray(segment)) {
      throw new Error("Invalid LLC segment");
    }

    const item = segment as Record<string, unknown>;
    if (typeof item.start !== "number" || !Number.isFinite(item.start) || item.start < 0) {
      throw new Error("Invalid LLC segment start");
    }
    if (
      item.end !== undefined &&
      (typeof item.end !== "number" || !Number.isFinite(item.end) || item.end <= item.start)
    ) {
      throw new Error("Invalid LLC segment end");
    }
    if (typeof item.name !== "string") {
      throw new Error("Invalid LLC segment name");
    }
    return {
      start: item.start,
      ...(typeof item.end === "number" ? { end: item.end } : {}),
      name: item.name,
      ...(item.tags !== undefined ? { tags: item.tags } : {}),
    };
  });

  const rawSubtitles = project.subtitles ?? [];
  if (!Array.isArray(rawSubtitles)) {
    throw new Error("Invalid LLC subtitles");
  }

  const subtitles = rawSubtitles.map((subtitle) => {
    if (!subtitle || typeof subtitle !== "object" || Array.isArray(subtitle)) {
      throw new Error("Invalid LLC subtitle");
    }
    const item = subtitle as Record<string, unknown>;
    if (typeof item.content !== "string") {
      throw new Error("Invalid LLC subtitle content");
    }
    const rawIndex = item.index;
    if (
      rawIndex !== undefined &&
      rawIndex !== null &&
      (typeof rawIndex !== "number" || !Number.isInteger(rawIndex))
    ) {
      throw new Error("Invalid LLC subtitle index");
    }
    return {
      content: item.content,
      index: typeof rawIndex === "number" && rawIndex >= 0 ? rawIndex : null,
    };
  });

  return { cutSegments, subtitles };
}

/** Convert runtime subtitle links into stable LLC segment positions. */
export function serializeProjectSubtitles<T extends IdentifiedSegment>(
  subtitles: readonly SegmentSubtitle[],
  segments: readonly T[],
): ProjectSubtitle[] {
  return subtitles.map(({ sourceId, content }) => {
    const index = sourceId === null ? -1 : segments.findIndex((segment) => segment.id === sourceId);
    return { index: index >= 0 ? index : null, content };
  });
}

/** Restore LLC subtitle positions as runtime segment ID links. */
export function restoreProjectSubtitles<T extends IdentifiedSegment>(
  subtitles: readonly ProjectSubtitle[],
  segments: readonly T[],
): SegmentSubtitle[] {
  return subtitles.map(({ index, content }) => {
    const segment = index !== null && Number.isInteger(index) && index >= 0 ? segments[index] : undefined;
    return { sourceId: segment?.id ?? null, content };
  });
}

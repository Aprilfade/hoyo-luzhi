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


export interface ValidatedProjectData {
  cutSegments: Array<Record<string, unknown>>;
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
    for (const key of ["start", "end"] as const) {
      const time = item[key];
      if (time !== undefined && (typeof time !== "number" || !Number.isFinite(time))) {
        throw new Error(`Invalid LLC segment ${key}`);
      }
    }
    return item;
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
    const segment = index !== null && Number.isInteger(index) && index >= 0 ? segments[index] : undefined;
    return { sourceId: segment?.id ?? null, content };
  });
}

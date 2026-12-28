import type {
  CityPackInfo,
  DaylightTimeline,
  PlaceSearchRequest,
  PlaceSearchResult,
  ReplannedWalk,
  ReplanWalkRequest,
  SunLoopPlan,
  SunLoopRequest,
  SunMapSnapshot,
  SunlitPlaceSuggestion,
  SunlitSuggestionsRequest,
  SunnyRoutePlan,
  SunnyRouteRequest,
} from './walk-planner';
import type {
  PlannerWorkerRequest,
  PlannerWorkerResponse,
} from './worker-protocol';

export interface PlannerWorkerClient {
  loadCityPack(packBuffer: ArrayBuffer): Promise<CityPackInfo>;
  getDaylightTimeline(referenceTimestampMs: number): Promise<DaylightTimeline>;
  evaluateSunMap(timestampMs: number): Promise<SunMapSnapshot>;
  planSunnyRoutes(request: SunnyRouteRequest): Promise<SunnyRoutePlan>;
  planSunLoops(request: SunLoopRequest): Promise<SunLoopPlan>;
  replanWalk(request: ReplanWalkRequest): Promise<ReplannedWalk>;
  searchPlaces(request: PlaceSearchRequest): Promise<PlaceSearchResult[]>;
  suggestSunlitPlaces(
    request: SunlitSuggestionsRequest,
  ): Promise<SunlitPlaceSuggestion[]>;
  terminate(): void;
}

export const PLANNER_WORKER_URL = new URL(
  './planner.worker.ts',
  import.meta.url,
).toString();

export function createPlannerWorkerClient(): PlannerWorkerClient {
  const worker = new Worker(new URL('./planner.worker.ts', import.meta.url), {
    type: 'module',
  });

  let nextId = 1;
  const pending = new Map<
    number,
    {
      resolve: (response: PlannerWorkerResponse) => void;
      reject: (error: Error) => void;
    }
  >();

  worker.onmessage = (event: MessageEvent<PlannerWorkerResponse>) => {
    const response = event.data;
    const entry = pending.get(response.id);
    if (!entry) return;
    pending.delete(response.id);
    if (!response.ok) {
      entry.reject(new Error(response.error));
      return;
    }
    entry.resolve(response);
  };

  worker.onerror = (event: ErrorEvent) => {
    const err = new Error(event.message || 'Walk Planner worker error');
    for (const entry of pending.values()) {
      entry.reject(err);
    }
    pending.clear();
  };

  function send(
    request: PlannerWorkerRequest,
    transfer: Transferable[] = [],
  ): Promise<PlannerWorkerResponse> {
    return new Promise((resolve, reject) => {
      pending.set(request.id, { resolve, reject });
      worker.postMessage(request, transfer);
    });
  }

  return {
    async loadCityPack(packBuffer: ArrayBuffer): Promise<CityPackInfo> {
      const response = await send(
        { id: nextId++, type: 'load-pack', packBuffer },
        [packBuffer],
      );
      if (!response.ok || response.type !== 'pack-loaded') {
        throw new Error('Unexpected worker response for load-pack');
      }
      return response.packInfo;
    },

    async getDaylightTimeline(
      referenceTimestampMs: number,
    ): Promise<DaylightTimeline> {
      const response = await send({
        id: nextId++,
        type: 'get-daylight-timeline',
        referenceTimestampMs,
      });
      if (!response.ok || response.type !== 'daylight-timeline') {
        throw new Error(
          'Unexpected worker response for get-daylight-timeline',
        );
      }
      return response.timeline;
    },

    async evaluateSunMap(timestampMs: number): Promise<SunMapSnapshot> {
      const response = await send({
        id: nextId++,
        type: 'evaluate-sun-map',
        timestampMs,
      });
      if (!response.ok || response.type !== 'sun-map') {
        throw new Error('Unexpected worker response for evaluate-sun-map');
      }
      return response.snapshot;
    },

    async planSunnyRoutes(request: SunnyRouteRequest): Promise<SunnyRoutePlan> {
      const response = await send({
        id: nextId++,
        type: 'plan-sunny-routes',
        request,
      });
      if (!response.ok || response.type !== 'sunny-routes') {
        throw new Error('Unexpected worker response for plan-sunny-routes');
      }
      return response.plan;
    },

    async planSunLoops(request: SunLoopRequest): Promise<SunLoopPlan> {
      const response = await send({
        id: nextId++,
        type: 'plan-sun-loops',
        request,
      });
      if (!response.ok || response.type !== 'sun-loops') {
        throw new Error('Unexpected worker response for plan-sun-loops');
      }
      return response.plan;
    },

    async replanWalk(request: ReplanWalkRequest): Promise<ReplannedWalk> {
      const response = await send({
        id: nextId++,
        type: 'replan-walk',
        request,
      });
      if (!response.ok || response.type !== 'replanned-walk') {
        throw new Error('Unexpected worker response for replan-walk');
      }
      return response.result;
    },

    async searchPlaces(
      request: PlaceSearchRequest,
    ): Promise<PlaceSearchResult[]> {
      const response = await send({
        id: nextId++,
        type: 'search-places',
        request,
      });
      if (!response.ok || response.type !== 'place-search-results') {
        throw new Error('Unexpected worker response for search-places');
      }
      return response.results;
    },

    async suggestSunlitPlaces(
      request: SunlitSuggestionsRequest,
    ): Promise<SunlitPlaceSuggestion[]> {
      const response = await send({
        id: nextId++,
        type: 'suggest-sunlit-places',
        request,
      });
      if (!response.ok || response.type !== 'sunlit-suggestions') {
        throw new Error(
          'Unexpected worker response for suggest-sunlit-places',
        );
      }
      return response.suggestions;
    },

    terminate(): void {
      worker.terminate();
      pending.clear();
    },
  };
}

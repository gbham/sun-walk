import {
  createWalkPlanner,
  type CityPackInfo,
  type SunMapSnapshot,
  type WalkPlanner,
} from './walk-planner';

export type PlannerWorkerRequest =
  | { id: number; type: 'load-pack'; packBuffer: ArrayBuffer }
  | { id: number; type: 'evaluate-sun-map'; timestampMs: number };

export type PlannerWorkerResponse =
  | { id: number; ok: true; type: 'pack-loaded'; packInfo: CityPackInfo }
  | { id: number; ok: true; type: 'sun-map'; snapshot: SunMapSnapshot }
  | { id: number; ok: false; error: string };

export function createPlannerWorkerHandler(): (
  request: PlannerWorkerRequest,
) => PlannerWorkerResponse {
  let planner: WalkPlanner | null = null;

  return (request: PlannerWorkerRequest): PlannerWorkerResponse => {
    try {
      switch (request.type) {
        case 'load-pack': {
          planner = createWalkPlanner(request.packBuffer);
          return {
            id: request.id,
            ok: true,
            type: 'pack-loaded',
            packInfo: planner.getPackInfo(),
          };
        }
        case 'evaluate-sun-map': {
          if (!planner) {
            return {
              id: request.id,
              ok: false,
              error: 'City Pack is not loaded yet',
            };
          }
          return {
            id: request.id,
            ok: true,
            type: 'sun-map',
            snapshot: planner.evaluateSunMap(request.timestampMs),
          };
        }
      }
    } catch (err) {
      return {
        id: request.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };
}

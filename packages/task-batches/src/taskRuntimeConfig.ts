import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { load } from 'js-yaml';
import { assertSharedWorkerMounts, assertWorkerPoolSize, type TaskRunBudgets, type TaskWorkerPoolConfig } from '@slopify/execution';
import type { TaskBatchMode } from './taskBatch.js';

export interface TaskRuntimeConfig extends TaskWorkerPoolConfig {
  mode?: TaskBatchMode;
  /** Plafonds du run entier, déclarés une fois et figés avec le reste de la configuration. */
  budgets?: TaskRunBudgets;
}

/**
 * Plafonds acceptés dans `.slopify/runtime.yaml`, avec leur validation. Une clé inconnue est
 * refusée : un plafond mal orthographié ne doit pas laisser croire qu'il s'applique.
 */
function assertRunBudgets(value: unknown): TaskRunBudgets {
  if (!isRecord(value)) throw new Error('budgets must be an object with turns, tokens, priceUsd and durationSeconds.');
  const unknown = Object.keys(value).filter(key => !['turns', 'tokens', 'priceUsd', 'durationSeconds'].includes(key));
  if (unknown.length) throw new Error(`budgets accepts turns, tokens, priceUsd and durationSeconds only; found ${unknown.join(', ')}.`);
  const positiveInteger = (key: string): number | undefined => {
    const candidate = value[key];
    if (candidate === undefined) return undefined;
    if (typeof candidate !== 'number' || !Number.isInteger(candidate) || candidate < 1) {
      throw new Error(`budgets.${key} must be an integer from 1.`);
    }
    return candidate;
  };
  const turns = positiveInteger('turns');
  const tokens = positiveInteger('tokens');
  const durationSeconds = positiveInteger('durationSeconds');
  const price = value.priceUsd;
  if (price !== undefined && (typeof price !== 'number' || !Number.isFinite(price) || price <= 0)) {
    throw new Error('budgets.priceUsd must be a positive number of dollars.');
  }
  return {
    ...(turns !== undefined ? { turns } : {}), ...(tokens !== undefined ? { tokens } : {}),
    ...(typeof price === 'number' ? { priceUsd: price } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
  };
}

/** Un objet JSON non tableau : la forme attendue du bloc de plafonds. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Runtime configuration is frozen by the batch service when a run is created. */
export async function loadTaskRuntimeConfig(repositoryPath:string):Promise<TaskRuntimeConfig> {
  let text:string;
  try{text=await readFile(path.join(repositoryPath,'.slopify','runtime.yaml'),'utf8');}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {size:10,mounts:[],lifecycle:'reuse'};throw error;}
  const document=load(text);
  if(!document||typeof document!=='object'||Array.isArray(document))throw new Error('Runtime YAML must be an object.');
  const mode=(document as {mode?:unknown}).mode;
  if(mode!==undefined&&mode!=='sandbox'&&mode!=='local')throw new Error('mode must be sandbox or local.');
  const declared=(document as {budgets?:unknown}).budgets;
  const budgets=declared===undefined||declared===null?undefined:assertRunBudgets(declared);
  const workers=(document as {workers?:unknown}).workers;
  if(!workers||typeof workers!=='object'||Array.isArray(workers))throw new Error('Runtime YAML must define workers.');
  const input=workers as Record<string,unknown>;
  const size=input.size??10,mounts=input.mounts??[],lifecycle=input.lifecycle??'reuse';
  if(typeof size!=='number')throw new Error('workers.size must be an integer from 1 to 10.');
  assertWorkerPoolSize(size,'workers.size');
  if(!Array.isArray(mounts)||mounts.some(value=>typeof value!=='string'))throw new Error('workers.mounts must contain absolute readonly paths ending in :ro.');
  assertSharedWorkerMounts(mounts as string[],'workers.mounts');
  if(lifecycle!=='reuse'&&lifecycle!=='recreate')throw new Error('workers.lifecycle must be reuse or recreate.');
  if(input.image!==undefined&&(typeof input.image!=='string'||!input.image.trim()))throw new Error('workers.image must be a nonempty Docker image reference.');
  return {size,mounts:mounts as string[],lifecycle,...(mode?{mode}:{}),...(typeof input.image==='string'?{image:input.image}:{}),
    ...(budgets&&Object.keys(budgets).length?{budgets}:{})};
}

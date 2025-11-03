import dotenv from 'dotenv'
import { resolve } from 'path'

dotenv.config({ path: resolve(__dirname, '../../../.env') })

export const config = {
  redis: {
    url: process.env.REDIS_URL || 'redis://localhost:6379',
  },
  database: {
    url: process.env.DATABASE_URL || 'postgresql://user:pass@localhost:5432/social_saas',
  },
  worker: {
    concurrency: Number(process.env.WORKER_CONCURRENCY || 5),
  },
  moderation: {
    openaiApiKey: process.env.OPENAI_API_KEY,
    model: process.env.OPENAI_MODEL || 'gpt-4',
    enabled: (process.env.MODERATION_ENGINE || 'rule-based') !== 'disabled',
  },
  meta: {
    graphVersion: process.env.META_GRAPH_VERSION || 'v21.0',
  },
}

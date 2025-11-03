import axios from 'axios'
import type {
  Prisma,
  YoutubeComment as YoutubeCommentRecord,
  InstagramComment as InstagramCommentRecord,
} from '@prisma/client'
import { Job } from 'bullmq'
import { prisma } from '../lib/prisma'
import { CommentSyncJob } from '../queues'
import { moderationQueue } from '../queues'
import { config } from '../config'

type QueueCandidate = {
  id: string
  text: string
}

/**
 * 댓글 동기화 작업 엔트리포인트
 *
 * API 레이어에서 큐잉된 작업을 받아 실제 데이터를 동기화하고,
 * 필요한 경우 모더레이션 큐에 추가한다.
 */
export async function processCommentSyncJob(job: Job<CommentSyncJob>) {
  const { platform, userId, videoId, mediaId, pageId } = job.data

  console.log(`[Sync] Processing ${platform} sync job for user ${userId}`)

  try {
    if (platform === 'youtube' && videoId) {
      return await syncYoutubeComments(userId, videoId)
    }

    if (platform === 'instagram' && mediaId && pageId) {
      return await syncInstagramComments(userId, mediaId, pageId)
    }

    throw new Error('Invalid sync job payload')
  } catch (error: any) {
    console.error('[Sync] Job failed:', error)
    throw error
  }
}

async function syncYoutubeComments(userId: string, videoId: string) {
  console.log(`[Sync][YouTube] Video ${videoId}`)

  const account = await prisma.account.findUnique({
    where: {
      userId_provider: {
        userId,
        provider: 'google',
      },
    },
  })

  if (!account?.accessToken) {
    throw new Error('Google account not found or missing access token')
  }

  const { google } = await import('googleapis')
  const youtube = google.youtube('v3')

  const oauth2Client = new google.auth.OAuth2()
  oauth2Client.setCredentials({ access_token: account.accessToken })

  const response = await youtube.commentThreads.list({
    auth: oauth2Client,
    part: ['snippet', 'replies'],
    videoId,
    maxResults: 100,
    order: 'time',
  })

  const threads = response.data.items ?? []
  console.log(`[Sync][YouTube] Retrieved ${threads.length} threads`)

  const existingComments = await prisma.youtubeComment.findMany({
    where: { videoId },
  })
  const existingMap = new Map<string, YoutubeCommentRecord>()
  for (const comment of existingComments) {
    existingMap.set(comment.commentId, comment)
  }

  const upserts: Prisma.PrismaPromise<unknown>[] = []
  const queueMap = new Map<string, string>() // commentId -> text

  const registerCandidate = (id: string, text: string, snippetUpdatedAt?: string) => {
    const existing = existingMap.get(id)
    const updatedAtIso = snippetUpdatedAt ? new Date(snippetUpdatedAt).toISOString() : undefined
    const existingUpdatedAtIso = existing?.updatedAt ? existing.updatedAt.toISOString() : undefined

    const hasChanged =
      !existing ||
      existing.text !== text ||
      (updatedAtIso && updatedAtIso !== existingUpdatedAtIso)

    if (hasChanged) {
      queueMap.set(id, text)
    }
  }

  for (const thread of threads) {
    const topComment = thread.snippet?.topLevelComment
    const topSnippet = topComment?.snippet

    if (!topComment?.id || !topSnippet) continue

    const publishedAt = new Date(topSnippet.publishedAt ?? Date.now())

    upserts.push(
      prisma.youtubeComment.upsert({
        where: { commentId: topComment.id },
        create: {
          commentId: topComment.id,
          videoId,
          text: topSnippet.textDisplay ?? '',
          authorName: topSnippet.authorDisplayName ?? 'Unknown',
          authorChannelId: topSnippet.authorChannelId?.value ?? undefined,
          likeCount: topSnippet.likeCount ?? 0,
          publishedAt,
        },
        update: {
          text: topSnippet.textDisplay ?? '',
          authorName: topSnippet.authorDisplayName ?? 'Unknown',
          authorChannelId: topSnippet.authorChannelId?.value ?? undefined,
          likeCount: topSnippet.likeCount ?? 0,
        },
      }),
    )

    registerCandidate(topComment.id, topSnippet.textDisplay ?? '', topSnippet.updatedAt ?? undefined)

    const replies = thread.replies?.comments ?? []
    for (const reply of replies) {
      const replySnippet = reply.snippet
      if (!reply?.id || !replySnippet) continue

      upserts.push(
        prisma.youtubeComment.upsert({
          where: { commentId: reply.id },
          create: {
            commentId: reply.id,
            videoId,
            parentId: topComment.id,
            text: replySnippet.textDisplay ?? '',
            authorName: replySnippet.authorDisplayName ?? 'Unknown',
            authorChannelId: replySnippet.authorChannelId?.value ?? undefined,
            likeCount: replySnippet.likeCount ?? 0,
            publishedAt: new Date(replySnippet.publishedAt ?? Date.now()),
          },
          update: {
            text: replySnippet.textDisplay ?? '',
            authorName: replySnippet.authorDisplayName ?? 'Unknown',
            authorChannelId: replySnippet.authorChannelId?.value ?? undefined,
            likeCount: replySnippet.likeCount ?? 0,
          },
        }),
      )

      registerCandidate(reply.id, replySnippet.textDisplay ?? '', replySnippet.updatedAt ?? undefined)
    }
  }

  if (upserts.length) {
    await prisma.$transaction(upserts)
  }

  console.log(`[Sync][YouTube] Upserted ${upserts.length} comments (including replies)`)

  const queueCandidates = await filterQueuedComments(Array.from(queueMap.entries()), 'youtube')

  await enqueueModeration(queueCandidates, 'youtube', userId)

  return {
    success: true,
    platform: 'youtube' as const,
    total: upserts.length,
    queued: queueCandidates.length,
  }
}

async function syncInstagramComments(userId: string, mediaId: string, pageId: string) {
  console.log(`[Sync][Instagram] Media ${mediaId} (page ${pageId})`)

  const media = await prisma.instagramMedia.findFirst({
    where: {
      OR: [{ id: mediaId }, { mediaId }],
      page: { userId, id: pageId },
    },
    include: {
      page: true,
    },
  })

  if (!media?.page) {
    throw new Error('Instagram media or page not found for user')
  }

  const response = await axios.get(
    `https://graph.facebook.com/${config.meta.graphVersion}/${media.mediaId}/comments`,
    {
      params: {
        access_token: media.page.accessToken,
        fields:
          'id,text,username,timestamp,like_count,hidden,replies{id,text,username,timestamp,like_count}',
        limit: 100,
      },
    },
  )

  const fetched = response.data?.data ?? []
  console.log(`[Sync][Instagram] Retrieved ${fetched.length} comments`)

  const existing = await prisma.instagramComment.findMany({
    where: { mediaId: media.id },
  })
  const existingMap = new Map<string, InstagramCommentRecord>()
  for (const comment of existing) {
    existingMap.set(comment.commentId, comment)
  }

  const upserts: Prisma.PrismaPromise<unknown>[] = []
  const queueMap = new Map<string, string>()

  const registerCandidate = (id: string, text: string, hidden: boolean, likeCount: number) => {
    const existingComment = existingMap.get(id)
    const hasChanged =
      !existingComment ||
      existingComment.text !== text ||
      existingComment.hidden !== hidden ||
      existingComment.likeCount !== likeCount

    if (hasChanged) {
      queueMap.set(id, text)
    }
  }

  const upsertComment = (comment: any, parentId?: string) => {
    if (!comment?.id) return

    const text = comment.text ?? ''
    const username = comment.username ?? 'unknown'
    const likeCount = comment.like_count ?? 0
    const hidden = Boolean(comment.hidden)
    const timestamp = new Date(comment.timestamp ?? Date.now())

    upserts.push(
      prisma.instagramComment.upsert({
        where: { commentId: comment.id },
        create: {
          commentId: comment.id,
          mediaId: media.id,
          parentId,
          text,
          username,
          hidden,
          likeCount,
          timestamp,
        },
        update: {
          text,
          username,
          hidden,
          likeCount,
        },
      }),
    )

    registerCandidate(comment.id, text, hidden, likeCount)

    const replies = Array.isArray(comment.replies?.data) ? comment.replies.data : []
    for (const reply of replies) {
      upsertComment(reply, comment.id)
    }
  }

  for (const comment of fetched) {
    upsertComment(comment)
  }

  if (upserts.length) {
    await prisma.$transaction(upserts)
  }

  console.log(`[Sync][Instagram] Upserted ${upserts.length} comments (including replies)`)

  const queueCandidates = await filterQueuedComments(Array.from(queueMap.entries()), 'instagram')

  await enqueueModeration(queueCandidates, 'instagram', userId)

  return {
    success: true,
    platform: 'instagram' as const,
    total: upserts.length,
    queued: queueCandidates.length,
  }
}

async function filterQueuedComments(
  entries: Array<[string, string]>,
  platform: 'youtube' | 'instagram',
) {
  if (!entries.length) {
    return [] as QueueCandidate[]
  }

  const candidates = entries.map(([id, text]) => ({ id, text }))
  const existingActions = await prisma.moderationAction.findMany({
    where: {
      platform,
      commentId: { in: candidates.map((c) => c.id) },
    },
    select: { commentId: true },
  })
  const alreadyQueued = new Set(existingActions.map((action) => action.commentId))

  return candidates.filter((candidate) => !alreadyQueued.has(candidate.id))
}

async function enqueueModeration(
  candidates: QueueCandidate[],
  platform: 'youtube' | 'instagram',
  userId: string,
) {
  if (!candidates.length) {
    console.log(`[Sync][${platform}] No moderation jobs queued`)
    return
  }

  for (const candidate of candidates) {
    await moderationQueue.add('moderate-comment', {
      commentId: candidate.id,
      commentText: candidate.text,
      platform,
      userId,
    })
  }

  console.log(
    `[Sync][${platform}] Queued ${candidates.length} moderation job${candidates.length > 1 ? 's' : ''}`,
  )
}

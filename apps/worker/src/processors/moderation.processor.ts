import { Job } from 'bullmq'
import { prisma } from '../lib/prisma'
import { getModerationEngine } from '../services/moderation'
import { ModerationJob } from '../queues'

type ModerationActionType = 'hide' | 'delete' | 'reply'

/**
 * Moderation job processor
 *
 * Evaluates the comment against the user's rules, logs the matches,
 * and executes the highest-priority automated action.
 */
export async function processModerationJob(job: Job<ModerationJob>) {
  const { commentId, commentText, platform, userId } = job.data

  console.log(`[Moderation] Processing comment ${commentId}`)

  try {
    const rules = await prisma.moderationRule.findMany({
      where: {
        userId,
        enabled: true,
        platform: { in: [platform, 'all'] },
      },
    })

    if (rules.length === 0) {
      console.log(`[Moderation] No active rules for user ${userId}`)
      return { skipped: true, reason: 'no_rules' }
    }

    const engine = getModerationEngine()
    const result = await engine.analyze(commentText, platform, rules as any)

    console.log('[Moderation] Rule evaluation:', {
      shouldModerate: result.shouldModerate,
      matches: result.matchedRules.length,
      suggestedAction: result.suggestedAction,
    })

    if (!result.shouldModerate || result.matchedRules.length === 0) {
      return { skipped: true, reason: 'no_match' }
    }

    const actionIdsByType = new Map<ModerationActionType, string[]>()
    const createdActions = []

    for (const match of result.matchedRules) {
      const actionType = match.action as ModerationActionType

      const actionRecord = await prisma.moderationAction.create({
        data: {
          ruleId: match.ruleId,
          commentId,
          platform,
          action: actionType,
          status: 'pending',
        },
      })

      createdActions.push(actionRecord)
      const list = actionIdsByType.get(actionType) ?? []
      list.push(actionRecord.id)
      actionIdsByType.set(actionType, list)
    }

    const suggestedAction = result.suggestedAction as ModerationActionType | undefined

    if (suggestedAction) {
      const targetActionIds = actionIdsByType.get(suggestedAction) ?? []
      if (targetActionIds.length > 0) {
        await executeAction(commentId, platform, suggestedAction, userId, targetActionIds)
      }

      // Mark lower-priority actions as completed (skipped)
      for (const [actionType, ids] of actionIdsByType.entries()) {
        if (actionType === suggestedAction) continue
        await prisma.moderationAction.updateMany({
          where: { id: { in: ids } },
          data: {
            status: 'done',
            error: 'skipped_due_to_priority',
          },
        })
      }
    } else {
      // No automated action selected; close out logs to avoid pending backlog
      await prisma.moderationAction.updateMany({
        where: { id: { in: createdActions.map((action) => action.id) } },
        data: {
          status: 'done',
          error: 'no_automated_action',
        },
      })
    }

    return {
      success: true,
      matchedRules: result.matchedRules.length,
      action: suggestedAction,
    }
  } catch (error: any) {
    console.error(`[Moderation] Failed to process comment ${commentId}:`, error)
    throw error
  }
}

async function executeAction(
  commentId: string,
  platform: 'youtube' | 'instagram',
  action: ModerationActionType,
  userId: string,
  actionLogIds: string[],
) {
  if (actionLogIds.length === 0) return

  try {
    console.log(`[Action] Executing ${action} for ${platform} comment ${commentId}`)

    // TODO:
    //  - YouTube: invoke Google API for delete/hide/reply
    //  - Instagram: invoke Meta Graph API for hide/delete/reply
    // For now we only reflect the state in the local database where possible.
    if (platform === 'instagram' && action === 'hide') {
      await prisma.instagramComment.updateMany({
        where: { commentId },
        data: { hidden: true },
      })
    }

    await prisma.$transaction([
      prisma.moderationAction.updateMany({
        where: { id: { in: actionLogIds } },
        data: {
          status: 'done',
          error: null,
        },
      }),
      prisma.auditLog.create({
        data: {
          userId,
          platform,
          entityType: 'comment',
          entityId: commentId,
          action: `auto_${action}`,
          meta: { moderationActions: actionLogIds },
        },
      }),
    ])

    console.log(`[Action] ${action} completed for ${commentId}`)
  } catch (error: any) {
    console.error(`[Action] Failed to execute ${action} for ${commentId}:`, error)

    await prisma.moderationAction.updateMany({
      where: { id: { in: actionLogIds } },
      data: {
        status: 'failed',
        error: error.message,
      },
    })

    throw error
  }
}

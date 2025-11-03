import { google } from 'googleapis';
import axios from 'axios';
import { config, GOOGLE_OAUTH_SCOPES } from '../config';
import { GoogleTokens, YoutubeComment } from '../types';

const oauth2Client = new google.auth.OAuth2(
  config.GOOGLE_CLIENT_ID,
  config.GOOGLE_CLIENT_SECRET,
  config.GOOGLE_REDIRECT_URI
);

export class GoogleService {
  /**
   * OAuth ë¡ê·¸??URL ?ì±
   */
  static getAuthUrl(state?: string): string {
    return oauth2Client.generateAuthUrl({
      access_type: 'offline',
      scope: GOOGLE_OAUTH_SCOPES,
      prompt: 'consent',
      state,
    });
  }

  /**
   * Authorization Codeë¡?? í° êµí
   */
  static async exchangeCodeForTokens(code: string): Promise<GoogleTokens> {
    const { tokens } = await oauth2Client.getToken(code);
    
    if (!tokens.access_token) {
      throw new Error('Failed to get access token');
    }

    return {
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token ?? undefined,
      expires_in: tokens.expiry_date 
        ? Math.floor((tokens.expiry_date - Date.now()) / 1000) 
        : 3600,
      scope: tokens.scope || GOOGLE_OAUTH_SCOPES.join(' '),
      token_type: tokens.token_type || 'Bearer',
    };
  }

  /**
   * Refresh Token?¼ë¡ ??Access Token ë°ê¸
   */
  static async refreshAccessToken(refreshToken: string): Promise<string> {
    oauth2Client.setCredentials({ refresh_token: refreshToken });
    const { credentials } = await oauth2Client.refreshAccessToken();
    
    if (!credentials.access_token) {
      throw new Error('Failed to refresh access token');
    }

    return credentials.access_token;
  }

  /**
   * ?¬ì©???ë³´ ê°?¸ì¤ê¸?   */
  static async getUserInfo(accessToken: string) {
    const response = await axios.get(
      'https://www.googleapis.com/oauth2/v2/userinfo',
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      }
    );
    return response.data;
  }

  /**
   * ??YouTube ì±ë ?ë³´
   */
  static async getMyChannels(accessToken: string) {
    oauth2Client.setCredentials({ access_token: accessToken });
    const youtube = google.youtube({ version: 'v3', auth: oauth2Client });

    const response = await youtube.channels.list({
      part: ['snippet', 'contentDetails', 'statistics'],
      mine: true,
    });

    return response.data.items || [];
  }

  /**
   * ?¹ì  ë¹ë?¤ì ?ê? ëª©ë¡ (ìµë? 100ê°?
   */
  static async getVideoComments(
    accessToken: string,
    videoId: string,
    pageToken?: string
  ) {
    oauth2Client.setCredentials({ access_token: accessToken });
    const youtube = google.youtube({ version: 'v3', auth: oauth2Client });

    const response = await youtube.commentThreads.list({
      part: ['snippet', 'replies'],
      videoId,
      maxResults: 100,
      pageToken: pageToken || undefined,
      order: 'time',
    });

    const comments: YoutubeComment[] = [];

    response.data.items?.forEach((thread) => {
      const topComment = thread.snippet?.topLevelComment;
      if (topComment) {
        comments.push({
          id: topComment.id!,
          videoId,
          text: topComment.snippet?.textDisplay || '',
          authorDisplayName: topComment.snippet?.authorDisplayName || 'Unknown',
          authorChannelId: topComment.snippet?.authorChannelId?.value ?? undefined,
          likeCount: topComment.snippet?.likeCount || 0,
          publishedAt: topComment.snippet?.publishedAt || new Date().toISOString(),
          updatedAt: topComment.snippet?.updatedAt || new Date().toISOString(),
        });

        // ?µê???ì¶ê?
        thread.replies?.comments?.forEach((reply) => {
          comments.push({
            id: reply.id!,
            videoId,
            text: reply.snippet?.textDisplay || '',
            authorDisplayName: reply.snippet?.authorDisplayName || 'Unknown',
          authorChannelId: reply.snippet?.authorChannelId?.value ?? undefined,
            likeCount: reply.snippet?.likeCount || 0,
            publishedAt: reply.snippet?.publishedAt || new Date().toISOString(),
            updatedAt: reply.snippet?.updatedAt || new Date().toISOString(),
            parentId: topComment.id ?? undefined,
          });
        });
      }
    });

    return {
      comments,
      nextPageToken: response.data.nextPageToken,
    };
  }

  /**
   * ?ê? ??  (youtube.force-ssl ?¤ì½???ì)
   */
  static async deleteComment(accessToken: string, commentId: string) {
    oauth2Client.setCredentials({ access_token: accessToken });
    const youtube = google.youtube({ version: 'v3', auth: oauth2Client });

    await youtube.comments.delete({ id: commentId });
    return { success: true };
  }

  /**
   * ?ê????µê? ?¬ê¸°
   */
  static async replyToComment(
    accessToken: string,
    parentId: string,
    text: string
  ) {
    oauth2Client.setCredentials({ access_token: accessToken });
    const youtube = google.youtube({ version: 'v3', auth: oauth2Client });

    const response = await youtube.comments.insert({
      part: ['snippet'],
      requestBody: {
        snippet: {
          parentId,
          textOriginal: text,
        },
      },
    });

    return response.data;
  }

  /**
   * ?ê? ?¨ê?/ë³´ë¥ ì²ë¦¬
   */
  static async setModerationStatus(
    accessToken: string,
    commentId: string,
    status: 'heldForReview' | 'published' | 'rejected'
  ) {
    oauth2Client.setCredentials({ access_token: accessToken });
    const youtube = google.youtube({ version: 'v3', auth: oauth2Client });

    await youtube.comments.setModerationStatus({
      id: [commentId],
      moderationStatus: status,
    });

    return { success: true };
  }

  /**
   * ì±ë??ìµê·¼ ë¹ë??ëª©ë¡
   */
  static async getChannelVideos(
    accessToken: string,
    channelId: string,
    maxResults: number = 50
  ) {
    oauth2Client.setCredentials({ access_token: accessToken });
    const youtube = google.youtube({ version: 'v3', auth: oauth2Client });

    const response = await youtube.search.list({
      part: ['snippet'],
      channelId,
      maxResults,
      order: 'date',
      type: ['video'],
    });

    return response.data.items || [];
  }
}

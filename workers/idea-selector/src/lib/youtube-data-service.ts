import { google, Auth } from "googleapis";

export interface YouTubeVideo {
    id: string;
    title: string;
    description: string;
    publishedAt: string;
    tags?: string[];
    duration: string; // ISO 8601 duration
    isShort: boolean;
    thumbnailUrl?: string;
}

export interface YouTubeAnalytics {
    videoId: string;
    title: string;
    views: number;
    impressions: number;
    ctr: number; // click-through rate
    averageViewDuration: number; // seconds
    averageViewPercentage: number; // retention %
    comments: number;
    likes: number;
    publishedAt: string;
    isShort: boolean;
}

/**
 * YouTube Data API Service
 * Fetches channel videos and analytics automatically
 */
export class YouTubeDataService {
    private youtube;
    private youtubeAnalytics;
    private oauth2Client: Auth.OAuth2Client;

    constructor() {
        this.oauth2Client = new google.auth.OAuth2(
            process.env.YT_CLIENT_ID,
            process.env.YT_CLIENT_SECRET
        );

        this.oauth2Client.setCredentials({
            refresh_token: process.env.YT_REFRESH_TOKEN,
        });

        this.youtube = google.youtube({
            version: "v3",
            auth: this.oauth2Client,
        });

        this.youtubeAnalytics = google.youtubeAnalytics({
            version: "v2",
            auth: this.oauth2Client,
        });
    }

    /**
     * Fetch recent channel videos
     */
    async fetchRecentVideos(maxResults: number = 500, daysBack: number = 90): Promise<YouTubeVideo[]> {
        console.error(`📹 Fetching recent videos from channel (up to ${daysBack} days back, max ${maxResults})...`);

        try {
            // Get channel uploads playlist ID
            const channelResponse = await this.youtube.channels.list({
                part: ['contentDetails'],
                mine: true,
            });

            const uploadsPlaylistId = channelResponse.data.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
            if (!uploadsPlaylistId) {
                throw new Error('Could not find uploads playlist');
            }

            const videoIds: string[] = [];
            let nextPageToken: string | undefined | null = undefined;
            const cutoffDate = new Date();
            cutoffDate.setDate(cutoffDate.getDate() - daysBack);

            let reachedCutoff = false;

            // Fetch videos from uploads playlist with pagination
            do {
                const playlistResponse: any = await this.youtube.playlistItems.list({
                    part: ['snippet', 'contentDetails'],
                    playlistId: uploadsPlaylistId,
                    maxResults: 50,
                    pageToken: nextPageToken || undefined,
                });

                for (const item of playlistResponse.data.items || []) {
                    const publishedAt = item.snippet?.publishedAt;
                    if (publishedAt && new Date(publishedAt) < cutoffDate) {
                        reachedCutoff = true;
                    }
                    if (!reachedCutoff && videoIds.length < maxResults) {
                        if (item.contentDetails?.videoId) {
                            videoIds.push(item.contentDetails.videoId);
                        }
                    }
                }

                nextPageToken = playlistResponse.data.nextPageToken;

            } while (nextPageToken && !reachedCutoff && videoIds.length < maxResults);

            if (!videoIds || videoIds.length === 0) {
                console.error('⚠️ No videos found in channel');
                return [];
            }

            // Get detailed video info including duration. Batch in chunks of 50.
            const videos: YouTubeVideo[] = [];
            for (let i = 0; i < videoIds.length; i += 50) {
                const batchIds = videoIds.slice(i, i + 50);
                const videosResponse = await this.youtube.videos.list({
                    part: ['snippet', 'contentDetails'],
                    id: batchIds,
                });

                const batchVideos = videosResponse.data.items?.map(item => {
                    const duration = item.contentDetails?.duration || 'PT0S';
                const durationSeconds = this.parseDuration(duration);
                const isShort = durationSeconds <= 60; // Shorts are <= 60 seconds

                    return {
                        id: item.id!,
                        title: item.snippet?.title || '',
                        description: item.snippet?.description || '',
                        publishedAt: item.snippet?.publishedAt || '',
                        tags: item.snippet?.tags || [],
                        duration,
                        isShort,
                        thumbnailUrl: item.snippet?.thumbnails?.maxres?.url || item.snippet?.thumbnails?.high?.url || item.snippet?.thumbnails?.medium?.url || item.snippet?.thumbnails?.default?.url || '',
                    };
                }) || [];
            
                videos.push(...batchVideos);
            }

            console.error(`✅ Fetched ${videos.length} videos (${videos.filter(v => v.isShort).length} shorts, ${videos.filter(v => !v.isShort).length} long-form)`);
            return videos;

        } catch (error) {
            console.error('❌ Error fetching videos:', error);
            throw error;
        }
    }

    /**
     * Fetch analytics for videos
     */
    async fetchVideoAnalytics(videos: YouTubeVideo[], daysBack: number = 30): Promise<YouTubeAnalytics[]> {
        console.error(`📊 Fetching analytics for ${videos.length} videos (last ${daysBack} days)...`);

        const analytics: YouTubeAnalytics[] = [];
        const endDate = new Date();
        const startDate = new Date();
        startDate.setDate(startDate.getDate() - daysBack);

        try {
            // Batch fetch analytics
            for (const video of videos) {
                try {
                    const response = await this.youtubeAnalytics.reports.query({
                        ids: 'channel==MINE',
                        startDate: startDate.toISOString().split('T')[0],
                        endDate: endDate.toISOString().split('T')[0],
                        // Thumbnail CTR (videoThumbnailImpressionsClickRate) is only in bulk YouTube Reporting API,
                        // not Analytics API v2 reports.query; never substitute cardClickRate (info-card clicks).
                        metrics: 'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,comments,likes',
                        dimensions: 'video',
                        filters: `video==${video.id}`,
                        sort: '-views',
                    });

                    const row = response.data.rows?.[0];
                    if (row) {
                        analytics.push({
                            videoId: video.id,
                            title: video.title,
                            views: Number(row[1]) || 0,
                            impressions: 0,
                            ctr: 0,
                            averageViewDuration: Number(row[3]) || 0,
                            averageViewPercentage: Number(row[4]) || 0,
                            comments: Number(row[5]) || 0,
                            likes: Number(row[6]) || 0,
                            publishedAt: video.publishedAt,
                            isShort: video.isShort,
                        });
                    }
                } catch (error: any) {
                    // Skip videos with no analytics data
                    if (!error.message?.includes('insufficientPermissions')) {
                        console.error(`⚠️ Could not fetch analytics for video ${video.id}:`, error.message);
                    }
                }
            }

            console.error(`✅ Fetched analytics for ${analytics.length} videos`);
            return analytics;

        } catch (error) {
            console.error('❌ Error fetching analytics:', error);
            throw error;
        }
    }

    /**
     * Fetch audience retention curve (audienceWatchRatio by elapsedVideoTimeRatio).
     */
    async fetchRetentionCurve(videoId: string, daysBack: number = 90): Promise<Array<{ elapsedRatio: number; watchRatio: number }>> {
        const endDate = new Date();
        const startDate = new Date();
        startDate.setDate(startDate.getDate() - daysBack);
        try {
            const response = await this.youtubeAnalytics.reports.query({
                ids: 'channel==MINE',
                startDate: startDate.toISOString().split('T')[0],
                endDate: endDate.toISOString().split('T')[0],
                metrics: 'audienceWatchRatio',
                dimensions: 'elapsedVideoTimeRatio',
                filters: `video==${videoId}`,
                sort: 'elapsedVideoTimeRatio',
            });
            return (response.data.rows || [])
                .map(row => ({ elapsedRatio: Number(row[0]), watchRatio: Number(row[1]) }))
                .filter(pt => Number.isFinite(pt.elapsedRatio) && Number.isFinite(pt.watchRatio));
        } catch (error: any) {
            if (!error.message?.includes('insufficientPermissions')) {
                console.error(`⚠️ Could not fetch retention curve for ${videoId}:`, error.message);
            }
            return [];
        }
    }

    /**
     * Parse ISO 8601 duration to seconds
     */
    private parseDuration(duration: string): number {
        const match = duration.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
        if (!match) return 0;

        const hours = parseInt(match[1] || '0');
        const minutes = parseInt(match[2] || '0');
        const seconds = parseInt(match[3] || '0');

        return hours * 3600 + minutes * 60 + seconds;
    }

    /**
     * Upload / update custom thumbnail for a YouTube video
     */
    async updateThumbnail(youtubeVideoId: string, imageUrl: string): Promise<boolean> {
        try {
            console.error(`🖼️ Updating YouTube thumbnail for ${youtubeVideoId} from: ${imageUrl}`);
            const response = await fetch(imageUrl);
            if (!response.ok) {
                throw new Error(`Failed to fetch thumbnail image from ${imageUrl}: ${response.statusText}`);
            }
            const arrayBuffer = await response.arrayBuffer();
            const { Readable } = await import('stream');
            const stream = Readable.from(Buffer.from(arrayBuffer));

            await this.youtube.thumbnails.set({
                videoId: youtubeVideoId,
                media: {
                    mimeType: 'image/jpeg',
                    body: stream,
                },
            });
            console.error(`✅ Successfully updated thumbnail on YouTube for video ${youtubeVideoId}`);
            return true;
        } catch (error: any) {
            console.error(`❌ Failed to update YouTube thumbnail for ${youtubeVideoId}:`, error?.message || error);
            throw error;
        }
    }
}

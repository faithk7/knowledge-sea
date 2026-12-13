import { generateArticleHandler } from "./generate-article";
import { answerQuestionHandler } from "./answer-question";
import { rewriteArticleHandler } from "./rewrite-article";
import { publishBaiduKuHandler } from "./publish-baidu-ku";
import type { JobHandler } from "../types";

export const handlers: Record<string, JobHandler> = {
  generate_article: generateArticleHandler as JobHandler,
  answer_question: answerQuestionHandler as JobHandler,
  rewrite_article: rewriteArticleHandler as JobHandler,
  publish_baidu_ku: publishBaiduKuHandler as JobHandler,
};

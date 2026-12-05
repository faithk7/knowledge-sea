import { generateArticleHandler } from "./generate-article";
import { answerQuestionHandler } from "./answer-question";
import type { JobHandler } from "../types";

export const handlers: Record<string, JobHandler> = {
  generate_article: generateArticleHandler as JobHandler,
  answer_question: answerQuestionHandler as JobHandler,
};

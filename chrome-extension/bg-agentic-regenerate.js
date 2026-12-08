/**
 * bg-agentic-regenerate.js — regenerate a suite from review feedback, split out
 * of bg-agentic.js (IMPROVEMENT_PLAN cleanup).
 *
 * Service-worker global (importScripts), like the other bg-*.js files.
 */

async function handleRegenerateWithReview(data) {
  validateSettings(data.settings);

  // F03: regeneration must receive the ORIGINAL ticket and evidence, not only
  // the previous output text plus a review comment. Without them the regenerated
  // suite cannot be checked for relevance or grounding against anything.
  const { type, originalContent, userReview, settings, ticketData, appContext } = data;

  // Construct prompts based on type
  let systemMessage = '';
  let userMessage = '';

  if (type === 'analysis') {
    systemMessage = `You are a senior business analyst. You previously generated a requirement analysis, and the user has provided feedback to improve it.
Your task is to incorporate the user's feedback and generate an improved, more comprehensive version.`;

    userMessage = `Here is the original requirement analysis you generated:

---
${originalContent}
---

The user provided this feedback:
"${userReview}"

Please regenerate the requirement analysis incorporating the user's feedback. Maintain the same structured markdown format but enhance it based on the feedback provided.`;

  } else if (type === 'testScope') {
    systemMessage = `You are a test planning expert. You previously generated a test scope document, and the user has provided feedback to improve it.
Your task is to incorporate the user's feedback and generate an improved, more comprehensive version.`;

    userMessage = `Here is the original test scope you generated:

---
${originalContent}
---

The user provided this feedback:
"${userReview}"

Please regenerate the test scope incorporating the user's feedback. Maintain the same structured markdown format but enhance it based on the feedback provided.`;

  } else if (type === 'testCases') {
    systemMessage = `You are an expert QA engineer. You previously generated test cases, and the user has provided feedback to improve them.
Your task is to incorporate the user's feedback and generate improved test cases.

Generate test cases in this EXACT JSON format:
{
  "testCases": [
    {
      "id": "TC-XXX-001",
      "title": "Clear test case title",
      "category": "Positive|Negative|Edge|Integration",
      "priority": "P0|P1|P2|P3",
      "description": "What this test validates",
      "preconditions": "Setup required",
      "steps": ["Step 1", "Step 2", "Step 3"],
      "expected_result": "Expected outcome",
      "test_data": "Required test data"
    }
  ]
}`;

    const ticketBlock = ticketData
      ? `\nThe test cases must stay grounded in this ticket:\n---\n${formatTicketContextForPrompt(ticketData)}\n---\n`
      : '';

    userMessage = `Here are the original test cases you generated:

---
${originalContent}
---
${ticketBlock}
The user provided this feedback:
"${userReview}"

Please regenerate the test cases incorporating the user's feedback. Return the result as a JSON object with a "testCases" array. You can add new test cases, modify existing ones, or remove inadequate ones based on the feedback. Do not introduce duplicates of cases that are already present, and do not assert behaviour the ticket does not support.`;
  } else {
    throw new Error(`Unknown regeneration type: ${type}`);
  }

  // Call AI with properly separated system/user messages
  const userContent = [
    { type: 'text', text: userMessage }
  ];
  const improvedResponse = await callAI(systemMessage, userContent, settings);

  // Handle test cases specially (need JSON parsing)
  if (type === 'testCases') {
    try {
      const jsonMatch = improvedResponse.match(/\{[\s\S]*"testCases"[\s\S]*\}/);
      if (!jsonMatch) {
        throw new Error('No valid JSON found in improved response');
      }

      const parsed = JSON.parse(jsonMatch[0]);
      const improvedTestCases = parsed.testCases;

      if (!Array.isArray(improvedTestCases)) {
        throw new Error('testCases is not an array');
      }

      // F03: an edit is not a licence to bypass the gate. Editing a previously
      // clean suite could otherwise reintroduce duplicates and unsupported cases.
      const final = await finalizeGenerated(improvedTestCases, { ticketData, appContext, settings });
      return {
        improvedTestCases: final.testCases,
        rejected: final.rejected,
        preservedDistinctions: final.preservedDistinctions,
        qualityStats: final.stats,
        degradations: final.degradations
      };
    } catch (error) {
      throw new Error(`Failed to parse improved test cases: ${error.message}`);
    }
  } else {
    // For analysis and test scope, return the improved content directly
    return { improvedContent: improvedResponse };
  }
}

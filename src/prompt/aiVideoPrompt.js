'use strict';

// VoiceKit metadata for the WebRTC AI interview. Pure: no I/O.
// Adapted for HireBot_AI_Interview_Lab (no workflow/executionView dependency).

const NEUTRAL_PERSONA = 'your AI interviewer';

function oneLine(value) {
  return [...String(value ?? '')]
    .filter((ch) => ch.charCodeAt(0) >= 32 || /\s/.test(ch))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

function firstNameOf(session) {
  const explicit = oneLine(session.candidateFirstName);
  if (explicit) return explicit;
  const full = oneLine(session.candidateName);
  return full && full !== 'Candidate' ? full.split(' ')[0] : 'there';
}

function skillsLine(session) {
  const must = (session.mustSkills || []).map(oneLine).filter(Boolean).map((s) => `${s} (Required)`);
  const good = (session.goodSkills || []).map(oneLine).filter(Boolean).map((s) => `${s} (Nice-to-have)`);
  return [...must, ...good].join(', ');
}

// Candidate and role details only. The interviewer's instructions live in the VoiceKit
// assistant prompt. Never send a second prompt from here, because the two would conflict.
function buildInterviewContext({ session, companyName = '', hiringClientName = '', env = process.env }) {
  const company = oneLine(companyName);
  const rawClient = oneLine(hiringClientName);
  return {
    recruiterName: oneLine(env.RECRUITER_NAME) || NEUTRAL_PERSONA,
    company_name: company,
    hiring_client_name: rawClient && company && rawClient.toLowerCase() !== company.toLowerCase() ? rawClient : '',
    candidate_id: String(session.candidateId || ''),
    candidate_first_name: firstNameOf(session),
    candidate_last_name: oneLine(session.candidateLastName),
    candidate_type: 'interview',
    role_title: oneLine(session.jobTitle),
    skills: skillsLine(session),
    flow: 'interview',
  };
}

module.exports = { buildInterviewContext };

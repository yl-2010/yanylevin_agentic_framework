/**
 * ExampleCo notes for Yan and Nikita. The HTML shell is public.
 * The note text is not. Google session required.
 */

const { readSession } = require("./_auth");

const ALLOWED = new Set([
  "you@example.com",
  "friend@example.com",
]);

function notesPayload() {
  return {
    ok: true,
    title: "Accelerators",
    meta: "December 11, 2026 · ExampleCo",
    verdict: "Jan 14",
    summary: [
      "Three links from this morning, plus the programs already in your texts. No government grant shows up in that history.",
      "The first date is January 14. That is the Diamond Challenge deadline, 5pm Eastern. YC is the other one with a posted clock. Of the three Seattle pages you sent today, AI House is the one that publishes a check.",
    ],
    foot: "Ask in the chat to add a note. This page has no editor.",
    sections: [
      {
        id: "lg-first",
        heading: "Do these first",
        programs: [
          {
            name: "Diamond Challenge",
            href: "https://diamondchallenge.org/competition/",
            meta: "You asked on November 24",
            paragraphs: [
              "Yan had not heard of it and said you should look. The 2027 submission deadline is January 14, 5pm Eastern. Teams are 2 to 4 high school students, ages 14 to 18, plus one adult advisor who is at least 21. The two of you cover the students. You still need the advisor.",
              "The first round is a 3 to 5 page narrative and a 60 second video. First place in a track is $12,000. Prior revenue has to stay under $100,000. Nothing in the texts is close to that.",
            ],
          },
          {
            name: "Y Combinator",
            href: "https://www.ycombinator.com/apply",
            meta: "You named November 2 on October 26",
            paragraphs: [
              "That date was the on-time cutoff for Winter 2027, 8pm Pacific. Nothing in the texts shows the application went in. Late applications for that batch are still open. YC said people who applied on time would hear by December 11. The batch itself meets in San Francisco from January through March.",
              "On December 8 they posted the next on-time deadlines. Spring 2027 is February 15. Summer is April 26. Fall is July 26. Winter 2028 is November 8. They review early, so the date is the on-time line, and you can send it before then.",
            ],
            links: [
              {
                href: "https://www.ycombinator.com/blog/2027-app-and-demoday-dates",
                label: "2027 dates, posted December 8",
              },
            ],
          },
        ],
      },
      {
        id: "lg-morning",
        heading: "From this morning",
        programs: [
          {
            name: "Foundations",
            href: "https://fndtns.org/",
            meta: "Sent this morning",
            paragraphs: [
              "Invite-only founder community, with space in Capitol Hill and in San Francisco. The founder in residence program lists weekly office hours, pitch clinics, a monthly show and tell, and more than $350,000 in cloud and AI credits. The public page does not list a check or an application form. Someone has to bring you in.",
            ],
          },
          {
            name: "AI House",
            href: "https://aihouse.vc/",
            meta: "Sent this morning",
            paragraphs: [
              "This is the old AI2 Incubator. They renamed it in June 2026. The site is a community, an incubator, and a fund. Incubator applications are rolling, with no batch date.",
              "Their FAQ says they aim to invest $1M up front, one check, and take common stock. You agree the stake before they start. Every founder in the incubator spends at least a month working from their Seattle space. That month is easy from Kirkland.",
              "School is the hard part. They say students can apply, and that an accepted founder should be ready to go full time on the company. In November you two were still on a small SAFE. Yan floated a cap around $50k, or a $20k floor. You said a cap that low gives away too much of the company. A $1M common check is a different deal.",
            ],
            links: [
              {
                href: "https://apply.aihouse.vc/apply",
                label: "Incubator application",
              },
              {
                href: "https://aihouse.vc/faqs",
                label: "FAQ, including the check and the full-time line",
              },
            ],
          },
          {
            name: "WTIA",
            href: "https://www.washingtontechnology.org/startups/",
            meta: "Sent this morning",
            paragraphs: [
              "Washington Technology Industry Association, in Issaquah. The flagship program is a 4-month accelerator for pre-seed and seed founders. A cohort, mentors, investor intros, and a demo day. Founder Cohort+ is marked coming soon for 2026. The page does not list equity terms or a current cohort date. Nick Ellingson runs the innovation group. Amelia Marckworth runs the programs.",
            ],
          },
        ],
      },
      {
        id: "lg-texts",
        heading: "Already in the texts",
        programs: [
          {
            name: "Flying Fish",
            href: "https://www.flyingfish.vc/",
            meta: "August 21, Seattle fund",
            paragraphs: [
              "You said a VC there had shown a lot of interest, and that you were going to meet her about the deal and the connections. You said their checks are about $500k and up, a SAFE would not hurt, and you were not sure you wanted a VC round. Nothing after that text says the meeting happened. Flying Fish is a Seattle pre-seed and seed fund for AI companies.",
            ],
          },
        ],
      },
      {
        id: "lg-comps",
        heading: "Competitions already on the table",
        programs: [
          {
            name: "Congressional App Challenge",
            href: "https://www.congressionalappchallenge.us/",
            meta: "Submitted October 26",
            paragraphs: [
              "Exchange sent the receipt that afternoon. This one is done.",
            ],
          },
          {
            name: "Blue Ocean",
            href: "https://blueoceancompetition.org/compete/",
            meta: "Pitch due February 21, 2027",
            paragraphs: [
              "You both finished the mini-course. The certificate mail came around November 26. The pitch is still open. It is due February 21, 2027, at midnight in your time zone. Top 100 on April 5. The finale is May 13. The mini-course has to be finished before the pitch, and that part is already done.",
            ],
          },
          {
            name: "ExploraVision",
            href: "https://www.exploravision.org/rules-requirements/",
            meta: "On Yan's July list",
            paragraphs: [
              "Yan named this on July 6, in the same text as Congressional App Challenge and Blue Ocean. You liked that text on July 16. When the deadline chart went up in August, the next submit date was still not on the official rules. No date here until they post one.",
            ],
          },
        ],
      },
    ],
  };
}

async function sendSockethrNotes(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    res.status(405).json({ ok: false, error: "method not allowed" });
    return;
  }

  res.setHeader("Cache-Control", "no-store");
  const session = readSession(req);
  if (!session || !session.email) {
    res.status(401).json({ ok: false, error: "sign in" });
    return;
  }
  if (!ALLOWED.has(session.email)) {
    res.status(403).json({ ok: false, error: "not allowed" });
    return;
  }

  res.status(200).json(notesPayload());
};

module.exports = { sendSockethrNotes, notesPayload, ALLOWED };

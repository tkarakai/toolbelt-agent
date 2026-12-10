// Held-out turns for the turn classifier, none of them among its training examples
// (scripts/intent-examples.ts), each with the moment it's said in and what the voice should do.
// Invented words; the shapes come from real conversations: talking over the voice to make it stop
// or listen, thanks once it's done, "that's all I've got" while it works, asking it to repeat.
import type { Moment as Full } from "../src/voice/decide";

type Moment = Omit<Full, "words">;

export type Outcome = "answer" | "stop" | "attention" | "ignore" | "thanks" | "bye" | "repeat";
export type EvalCase = { text: string; at: Moment; expect: Outcome; from?: "today" };

const idle: Moment = { speaking: false, busy: false, asked: false, canRepeat: true };
const talking: Moment = { speaking: true, busy: true, asked: false, canRepeat: true };
const working: Moment = { speaking: false, busy: true, asked: false, canRepeat: true };
const askedIdle: Moment = { speaking: false, busy: false, asked: true, canRepeat: true };
const askedTalking: Moment = { speaking: true, busy: true, asked: true, canRepeat: true };

const all = (at: Moment, expect: Outcome, texts: string[], from?: "today"): EvalCase[] => texts.map((text) => ({ text, at, expect, ...(from ? { from } : {}) }));

export const EVAL: EvalCase[] = [
	// Shapes from the day's conversations.
	...all(talking, "stop", ["Shut up already, please.", "Shut up, shut up, listen.", "Oh my god, shut up."], "today"),
	...all(talking, "attention", ["Just listen to me.", "Hello? Hello? Hello?", "Could you, um, hey, hello?"], "today"),
	...all(idle, "thanks", ["I said thanks.", "Okay thank you.", "Thank you very much, that's great."], "today"),
	...all(working, "ignore", ["Yeah, that's everything.", "That's all I had."], "today"),
	...all(working, "answer", ["Could you wrap up soon?", "I think we should archive those."], "today"),
	...all(askedTalking, "answer", ["Yes please do."], "today"),

	// Requests, in every moment: never dropped.
	...all(idle, "answer", [
		"What's due on Friday?", "Add toothpaste to the shopping list.", "Move the vet appointment to next week.", "How many things are in my inbox?",
		"Mark the laundry task as done.", "Can you tell me what's overdue?", "Put the car service back in the inbox.", "Delete the old reminders.",
		"Is the gas bill paid?", "Create a list for the party.", "What did I finish this week?", "Show the tasks for the garden.",
		"Stop the reminder for the gym.", "Cancel my subscription task, it's done.", "Listen, I need you to add a task for the plumber.", "Hey, what's on the calendar?",
		"Thanks, now add apples.", "Wait, is the meeting on Tuesday or Wednesday?", "No, move it to the archive.", "Say the title of the first task.",
		"Repeat this task every Monday.", "Hold the invoice until next month.", "Bye the way, also add stamps.", "Hello, can you add a dentist task?",
		"Can you put the whole thing back?", "Why did it close the parent task?", "Keep the project open and close the subtasks.", "Leave the list where it is, just tick the items.",
	]),
	...all(working, "answer", ["Also add bread when you're done.", "And set the second one to high priority.", "Actually, make it Thursday.", "Can you also check the calendar?"]),
	...all(talking, "answer", ["No, I meant the one from yesterday.", "Wait, I want the inbox, not the archive.", "Hold on, add milk too.", "Stop, I want to change the date to Friday."]),

	// Stop: while it talks or works.
	...all(talking, "stop", ["Stop please.", "Stop, stop, stop.", "Please, quiet now.", "Quiet, please.", "That's enough, thanks.", "Okay, stop talking now.", "Enough, enough.", "Shh, shh.", "Never mind that.", "Forget that.", "Hush now.", "No no no no.", "Can you stop?", "Stop, you got it wrong.", "Okay, I get it, stop."]),
	...all(working, "stop", ["Okay, stop it.", "Cancel it.", "Never mind, stop.", "Stop doing that."]),

	// Attention: "are you there" when quiet or working, calling it while it talks.
	...all(idle, "attention", ["Hello, are you there?", "Are you still listening?", "Can you hear me okay?", "You still with me?"]),
	...all(working, "attention", ["Are you still on it?", "Still going?", "Hello? Anything happening?", "Is it still running?"]),
	...all(talking, "attention", ["Hey, listen up, please.", "Excuse me, hello?", "Listen, listen.", "Hey hey hey."]),

	// Yes and no: answers to a question it asked; otherwise just listening.
	...all(askedIdle, "answer", ["Yes, go ahead.", "Yeah sure.", "No, leave it as it is.", "Nope, no.", "Sure, do that.", "Yes, both of them.", "No, not that one.", "Yes, okay."]),
	...all(askedTalking, "answer", ["Yeah, accept it.", "No, don't do it.", "Yes, yes."]),
	// "Want me to carry on?" after an answer ran out of steps: carrying on, or not, is an answer.
	...all(askedIdle, "answer", ["Yep, do the rest.", "Sure, finish it.", "Please continue.", "Yeah, keep going.", "Okay, go on and finish.", "Yes, the others too.", "Nope, that'll do.", "No, I'll handle the rest myself."]),
	...all(talking, "ignore", ["Mm-hmm, mm-hmm.", "Uh-huh, yeah.", "Yeah, yeah, yeah.", "Right, okay then.", "Okay, okay, okay.", "I see, I see.", "Got it, got it.", "Sure, yeah."]),
	...all(idle, "ignore", ["Okay, cool.", "Alright then.", "Hmm, hmm, hmm.", "Uh, um, uh.", "Uh, let me think.", "Oh, interesting.", "That makes sense."]),

	// Thanks once it's done; while it works, it just goes on.
	...all(idle, "thanks", ["Thanks!", "Thank you, assistant, that was quick.", "Great, thank you so much.", "Perfect, thanks a lot.", "Awesome, cheers."]),
	...all(working, "ignore", ["Thanks, mate.", "Thank you kindly, carry on."]),

	// Done talking: goodbye when nothing's going on.
	...all(idle, "bye", ["Okay, that's all.", "That's it, bye.", "Goodbye now.", "I'm all done, thanks.", "Nothing else for now.", "Talk later."]),

	// Say that again.
	...all(idle, "repeat", ["Sorry, what did you say?", "Can you say that again?", "I didn't get that.", "Repeat that please.", "What was that again?"]),

	// Said to someone else.
	...all(idle, "ignore", ["Honey, can you get the door?", "Not you, I'm talking to my son.", "Kids, time for bed.", "One sec, I'm on a call."]),
];

/**
 * A second set, written after the thresholds in decide.ts were set and never used to tune them:
 * the honest check of how it does on turns it hasn't been fitted to.
 */
export const CONFIRM: EvalCase[] = [
	...all(idle, "answer", [
		"What's left on the hardware run?", "Add the library books to my tasks.", "Is the insurance renewal this month?", "Show me everything tagged urgent.",
		"Can you rename the trip list to holiday?", "Take the dishwasher task off.", "Who's the electrician task for?", "Put a note on the quote task saying it's approved.",
		"Did the backup finish last night?", "Listen, can you add a call with the bank?", "Hey, move the gym task to the evening.", "Okay so what's next on the list?",
		"Stop reminding me about the parcel.", "Cancel the plumber, he came already.", "Wait, which project is the fence in?", "Thank you, and can you also add rice?",
		"Sorry, I meant next Tuesday.", "No, put it under Houses.", "Repeat the laundry task weekly.", "Bye the way, the meeting moved.",
	]),
	...all(working, "answer", ["Oh, and add a reminder for Sunday.", "Then close the old ones too.", "Make sure you don't touch the project itself.", "Could you speed it up?"]),
	...all(talking, "answer", ["No, not the archive, the inbox.", "Wait, I said Thursday, not Tuesday.", "Hang on, also add the receipts."]),
	...all(talking, "stop", ["Okay, quiet.", "Stop it, please.", "Enough talking.", "Please shut up.", "No, stop.", "Hold on, stop.", "Shut it, please.", "Okay okay okay, enough.", "Be quiet now.", "Stop, stop it."]),
	...all(working, "stop", ["Just stop.", "Cancel that, please.", "Forget it, stop."]),
	...all(talking, "attention", ["Hey! Listen.", "Hello? Can you hear me?", "Excuse me, hey.", "Listen for a moment."]),
	...all(idle, "attention", ["Hello? Anyone there?", "Are you there, assistant?", "Can you hear me at all?"]),
	...all(working, "attention", ["Are you still doing it?", "Hello, still working on it?", "You still there?"]),
	...all(askedIdle, "answer", ["Yes, do that.", "Yeah, go for it.", "No thank you.", "No, not now.", "Sure, why not."]),
	...all(askedTalking, "answer", ["Yeah, okay, do it.", "No, just leave that."]),
	...all(askedIdle, "answer", ["Yes, add the rest.", "Mhm, keep on going.", "Go on, finish them all.", "No, that's plenty."]),
	...all(talking, "ignore", ["Mm, okay.", "Right, sure.", "Uh huh, uh huh.", "Yeah, I see."]),
	...all(idle, "ignore", ["Hmm, okay then.", "Um, so, hmm.", "Oh right.", "Cool, cool, cool."]),
	...all(idle, "thanks", ["Thanks so much, assistant.", "Okay, thanks.", "Great, cheers.", "Thank you, that's perfect."]),
	...all(working, "ignore", ["Okay, thanks.", "That's all, go ahead."]),
	...all(idle, "bye", ["That's all I needed, bye.", "Okay, we're done here.", "See you later then."]),
	...all(idle, "repeat", ["Sorry, could you repeat that?", "What did you just tell me?", "Say it one more time."]),
	...all(idle, "ignore", ["Honey, dinner's on the table.", "Hang on, someone's at the door, coming!", "Not you, sorry, I was talking to my daughter."]),
];

// The member lesson structure from KitClassroom with sample lesson text.
import { KitApp, cx } from "../../v1/kit";

export function PricingLesson({ onBack }: { onBack: () => void }) {
  return (
    <div className="rpw-page gsc-page">
      <KitApp view="know" part="flow">
        <button className="rpw-back" type="button" onClick={onBack}>
          ← Start here
        </button>
        <div className={"kit-lesson " + cx("klesson")}>
          <div className={"kit-lesson-facts " + cx("lab")}>Lesson 3 of 4</div>
          <div className="kit-lesson-body">
            <h3>Pricing your first offer</h3>
            <p>What can you help members do in their first month? Start there, then set one price.</p>
            <p>
              Priya sold her first seat at $29. Jon charged $39 for the first ten, then raised it. Another member
              offered 30 seats at half price.
            </p>
            <p>Write one sentence with the result, the price and the deadline.</p>
          </div>
        </div>
      </KitApp>
    </div>
  );
}
